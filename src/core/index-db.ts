import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  CleanupHistoryEntry,
  DiskAgeBuckets,
  DiskMonthlyBucket,
  DiskReport,
  HarnessId,
  NormalizedMessage,
  NormalizedSession,
  ParsedSessionBundle,
  ProjectDetail,
  ProjectLink,
  ProjectStorageSummary,
  ProjectSummary,
  SearchHit,
  SearchResult,
  SessionDetail,
  SessionListOptions,
  SourceDescriptor,
  ToolCallRecord,
} from './types.js';

export interface StoredSource {
  sourceKey: string;
  harness: HarnessId;
  path: string;
  mtimeMs: number;
  sizeBytes: number;
  indexedAt: number;
}

const SNIPPET_START = '[[MATCH]]';
const SNIPPET_END = '[[/MATCH]]';

function escapeFtsTerm(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

function buildContextSnippet(text: string, terms: string[], radius = 90): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';

  const lowerText = normalized.toLowerCase();
  let firstIdx = -1;
  for (const term of terms) {
    const idx = lowerText.indexOf(term.toLowerCase());
    if (idx !== -1 && (firstIdx === -1 || idx < firstIdx)) {
      firstIdx = idx;
    }
  }

  let start = 0;
  let end = Math.min(normalized.length, radius * 2);
  if (firstIdx !== -1) {
    start = Math.max(0, firstIdx - radius);
    end = Math.min(normalized.length, firstIdx + radius);
  }

  let slice = normalized.slice(start, end);
  if (start > 0) slice = `...${slice}`;
  if (end < normalized.length) slice = `${slice}...`;

  // Highlight unique terms case-insensitively without overlapping markers
  const uniqueTerms = [...new Set(terms.filter(Boolean))].sort((a, b) => b.length - a.length);
  if (uniqueTerms.length === 0) return slice;

  const escaped = uniqueTerms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(${escaped.join('|')})`, 'gi');
  return slice.replace(re, `${SNIPPET_START}$1${SNIPPET_END}`);
}

export class AtlasIndexDb {
  readonly dbPath: string;
  private db: DatabaseSync;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.initSchema();
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sources (
        source_key TEXT PRIMARY KEY,
        harness TEXT NOT NULL,
        path TEXT NOT NULL,
        mtime_ms REAL NOT NULL,
        size_bytes INTEGER NOT NULL,
        indexed_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        project_key TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        primary_path TEXT,
        repo_url TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS project_aliases (
        alias TEXT PRIMARY KEY,
        project_key TEXT NOT NULL REFERENCES projects(project_key) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS project_links (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_key TEXT NOT NULL REFERENCES projects(project_key) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        label TEXT NOT NULL,
        url TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        source_key TEXT NOT NULL REFERENCES sources(source_key) ON DELETE CASCADE,
        harness TEXT NOT NULL,
        source_kind TEXT NOT NULL DEFAULT 'local_harness',
        variant TEXT,
        native_id TEXT NOT NULL,
        title TEXT NOT NULL,
        preview TEXT NOT NULL,
        project_key TEXT,
        project_path TEXT,
        project_name TEXT,
        git_branch TEXT,
        model TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0,
        user_message_count INTEGER NOT NULL DEFAULT 0,
        assistant_message_count INTEGER NOT NULL DEFAULT 0,
        tool_call_count INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER,
        output_tokens INTEGER,
        estimated_cost_usd REAL,
        storage_bytes INTEGER NOT NULL DEFAULT 0,
        source_path TEXT NOT NULL,
        resume_command TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER,
        metadata_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_harness ON sessions(harness);
      CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_key);
      CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_source ON sessions(source_key);

      CREATE TABLE IF NOT EXISTS messages (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        thinking TEXT,
        tool_calls_json TEXT,
        model TEXT,
        timestamp INTEGER,
        tokens INTEGER,
        PRIMARY KEY (session_id, seq)
      );

      CREATE INDEX IF NOT EXISTS idx_messages_role ON messages(role);

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        session_id UNINDEXED,
        message_seq UNINDEXED,
        role UNINDEXED,
        content,
        tokenize='trigram'
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
        session_id UNINDEXED,
        title,
        preview,
        project_name,
        tokenize='trigram'
      );

      CREATE TABLE IF NOT EXISTS cleanup_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        executed_at INTEGER NOT NULL,
        action TEXT NOT NULL,
        item_count INTEGER NOT NULL,
        bytes_freed INTEGER NOT NULL,
        export_dir TEXT,
        summary_json TEXT NOT NULL
      );
    `);

    // Migrate existing cache DBs cleanly
    const cols = this.db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'expires_at')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN expires_at INTEGER;');
    }
  }

  getMeta(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  deleteMeta(key: string): void {
    this.db.prepare('DELETE FROM meta WHERE key = ?').run(key);
  }

  getCachedDiskReport(): DiskReport | undefined {
    const raw = this.getMeta('disk_report_v2');
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw) as DiskReport;
      if (parsed && typeof parsed.totalBytes === 'number' && Array.isArray(parsed.harnesses)) {
        return parsed;
      }
    } catch {
      // ignore corrupted cache
    }
    return undefined;
  }

  setCachedDiskReport(report: DiskReport): void {
    // Strip DB-enriched fields so they are always hydrated fresh on read
    const { largestSessions: _ls, projectStorage: _ps, cached: _c, ...persistable } = report;
    this.setMeta('disk_report_v2', JSON.stringify(persistable));
  }

  countExpiringSessions(withinDays = 7): number {
    const threshold = Date.now() + withinDays * 86_400_000;
    const row = this.db
      .prepare('SELECT COUNT(*) AS c FROM sessions WHERE expires_at IS NOT NULL AND expires_at <= ?')
      .get(threshold) as { c: number };
    return Number(row.c);
  }

  countExpiringSessionsByHarness(withinDays = 7): Partial<Record<HarnessId, number>> {
    const threshold = Date.now() + withinDays * 86_400_000;
    const rows = this.db
      .prepare('SELECT harness, COUNT(*) AS c FROM sessions WHERE expires_at IS NOT NULL AND expires_at <= ? GROUP BY harness')
      .all(threshold) as Array<{ harness: HarnessId; c: number }>;
    const map: Partial<Record<HarnessId, number>> = {};
    for (const r of rows) map[r.harness] = Number(r.c);
    return map;
  }

  getSource(sourceKey: string): StoredSource | undefined {
    const row = this.db
      .prepare('SELECT source_key, harness, path, mtime_ms, size_bytes, indexed_at FROM sources WHERE source_key = ?')
      .get(sourceKey) as
      | {
          source_key: string;
          harness: HarnessId;
          path: string;
          mtime_ms: number;
          size_bytes: number;
          indexed_at: number;
        }
      | undefined;
    if (!row) return undefined;
    return {
      sourceKey: row.source_key,
      harness: row.harness,
      path: row.path,
      mtimeMs: row.mtime_ms,
      sizeBytes: row.size_bytes,
      indexedAt: row.indexed_at,
    };
  }

  listSourceKeysByHarness(harness: HarnessId): string[] {
    const rows = this.db
      .prepare('SELECT source_key FROM sources WHERE harness = ?')
      .all(harness) as Array<{ source_key: string }>;
    return rows.map((r) => r.source_key);
  }

  deleteSource(sourceKey: string): void {
    const sessionRows = this.db
      .prepare('SELECT id FROM sessions WHERE source_key = ?')
      .all(sourceKey) as Array<{ id: string }>;

    const delMsgFts = this.db.prepare('DELETE FROM messages_fts WHERE session_id = ?');
    const delSessFts = this.db.prepare('DELETE FROM sessions_fts WHERE session_id = ?');

    this.db.exec('BEGIN');
    try {
      for (const row of sessionRows) {
        delMsgFts.run(row.id);
        delSessFts.run(row.id);
      }
      this.db.prepare('DELETE FROM sources WHERE source_key = ?').run(sourceKey);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  upsertSourceAndSessions(source: SourceDescriptor, bundles: ParsedSessionBundle[]): void {
    const now = Date.now();
    const existingSessions = this.db
      .prepare('SELECT id FROM sessions WHERE source_key = ?')
      .all(source.sourceKey) as Array<{ id: string }>;

    const delMsgFts = this.db.prepare('DELETE FROM messages_fts WHERE session_id = ?');
    const delSessFts = this.db.prepare('DELETE FROM sessions_fts WHERE session_id = ?');
    const delMessages = this.db.prepare('DELETE FROM messages WHERE session_id = ?');
    const delSession = this.db.prepare('DELETE FROM sessions WHERE id = ?');

    const upsertSource = this.db.prepare(`
      INSERT INTO sources (source_key, harness, path, mtime_ms, size_bytes, indexed_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_key) DO UPDATE SET
        harness = excluded.harness,
        path = excluded.path,
        mtime_ms = excluded.mtime_ms,
        size_bytes = excluded.size_bytes,
        indexed_at = excluded.indexed_at
    `);

    const upsertProject = this.db.prepare(`
      INSERT INTO projects (project_key, name, primary_path, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(project_key) DO UPDATE SET
        name = CASE WHEN excluded.name != '' THEN excluded.name ELSE projects.name END,
        primary_path = COALESCE(projects.primary_path, excluded.primary_path),
        created_at = MIN(projects.created_at, excluded.created_at),
        updated_at = MAX(projects.updated_at, excluded.updated_at)
    `);

    const insertAlias = this.db.prepare(`
      INSERT OR IGNORE INTO project_aliases (alias, project_key) VALUES (?, ?)
    `);

    const upsertSession = this.db.prepare(`
      INSERT INTO sessions (
        id, source_key, harness, source_kind, variant, native_id, title, preview,
        project_key, project_path, project_name, git_branch, model,
        created_at, updated_at, message_count, user_message_count,
        assistant_message_count, tool_call_count, input_tokens, output_tokens,
        estimated_cost_usd, storage_bytes, source_path, resume_command, archived, expires_at, metadata_json
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?
      )
      ON CONFLICT(id) DO UPDATE SET
        source_key = excluded.source_key,
        harness = excluded.harness,
        source_kind = excluded.source_kind,
        variant = excluded.variant,
        native_id = excluded.native_id,
        title = excluded.title,
        preview = excluded.preview,
        project_key = excluded.project_key,
        project_path = excluded.project_path,
        project_name = excluded.project_name,
        git_branch = excluded.git_branch,
        model = excluded.model,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        message_count = excluded.message_count,
        user_message_count = excluded.user_message_count,
        assistant_message_count = excluded.assistant_message_count,
        tool_call_count = excluded.tool_call_count,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        estimated_cost_usd = excluded.estimated_cost_usd,
        storage_bytes = excluded.storage_bytes,
        source_path = excluded.source_path,
        resume_command = excluded.resume_command,
        archived = excluded.archived,
        expires_at = excluded.expires_at,
        metadata_json = excluded.metadata_json
    `);

    const insertMessage = this.db.prepare(`
      INSERT INTO messages (session_id, seq, role, content, thinking, tool_calls_json, model, timestamp, tokens)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertMsgFts = this.db.prepare(`
      INSERT INTO messages_fts (session_id, message_seq, role, content)
      VALUES (?, ?, ?, ?)
    `);

    const insertSessFts = this.db.prepare(`
      INSERT INTO sessions_fts (session_id, title, preview, project_name)
      VALUES (?, ?, ?, ?)
    `);

    this.db.exec('BEGIN');
    try {
      // Remove stale sessions previously belonging to this source
      const nextIds = new Set(bundles.map((b) => b.session.id));
      for (const old of existingSessions) {
        if (!nextIds.has(old.id)) {
          delMsgFts.run(old.id);
          delSessFts.run(old.id);
          delSession.run(old.id);
        }
      }

      upsertSource.run(
        source.sourceKey,
        source.harness,
        source.path,
        source.mtimeMs,
        source.sizeBytes,
        now,
      );

      for (const bundle of bundles) {
        const s = bundle.session;
        if (s.projectKey) {
          upsertProject.run(
            s.projectKey,
            s.projectName ?? s.projectKey,
            s.projectPath ?? null,
            s.createdAt,
            s.updatedAt,
          );
          if (s.projectPath) {
            insertAlias.run(s.projectPath, s.projectKey);
          }
        }

        // Clear old messages and FTS entries for idempotency
        delMsgFts.run(s.id);
        delSessFts.run(s.id);
        delMessages.run(s.id);

        upsertSession.run(
          s.id,
          source.sourceKey,
          s.harness,
          s.sourceKind ?? 'local_harness',
          s.variant ?? null,
          s.nativeId,
          s.title,
          s.preview,
          s.projectKey ?? null,
          s.projectPath ?? null,
          s.projectName ?? null,
          s.gitBranch ?? null,
          s.model ?? null,
          s.createdAt,
          s.updatedAt,
          s.messageCount,
          s.userMessageCount,
          s.assistantMessageCount,
          s.toolCallCount,
          s.inputTokens ?? null,
          s.outputTokens ?? null,
          s.estimatedCostUsd ?? null,
          s.storageBytes,
          s.sourcePath,
          s.resumeCommand ?? null,
          s.archived ? 1 : 0,
          s.expiresAt ?? null,
          s.metadata ? JSON.stringify(s.metadata) : null,
        );

        insertSessFts.run(s.id, s.title, s.preview, s.projectName ?? '');

        for (const m of bundle.messages) {
          const toolJson = m.toolCalls && m.toolCalls.length > 0 ? JSON.stringify(m.toolCalls) : null;
          insertMessage.run(
            s.id,
            m.seq,
            m.role,
            m.content,
            m.thinking ?? null,
            toolJson,
            m.model ?? null,
            m.timestamp ?? null,
            m.tokens ?? null,
          );

          // Index searchable text: content + tool names/outputs concisely
          const searchableParts = [m.content];
          if (m.toolCalls && m.toolCalls.length > 0) {
            for (const tc of m.toolCalls) {
              searchableParts.push(tc.name);
              if (tc.input && tc.input.length <= 4000) searchableParts.push(tc.input);
            }
          }
          const searchable = searchableParts.filter(Boolean).join('\n');
          if (searchable.trim()) {
            insertMsgFts.run(s.id, m.seq, m.role, searchable);
          }
        }
      }

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private mapSessionRow(row: Record<string, unknown>): NormalizedSession {
    let metadata: Record<string, unknown> | undefined;
    if (typeof row.metadata_json === 'string' && row.metadata_json) {
      try {
        metadata = JSON.parse(row.metadata_json) as Record<string, unknown>;
      } catch {
        // ignore
      }
    }
    return {
      id: String(row.id),
      harness: row.harness as HarnessId,
      sourceKind: (row.source_kind as NormalizedSession['sourceKind']) ?? 'local_harness',
      variant: row.variant ? String(row.variant) : undefined,
      nativeId: String(row.native_id),
      title: String(row.title),
      preview: String(row.preview),
      projectKey: row.project_key ? String(row.project_key) : undefined,
      projectPath: row.project_path ? String(row.project_path) : undefined,
      projectName: row.project_name ? String(row.project_name) : undefined,
      gitBranch: row.git_branch ? String(row.git_branch) : undefined,
      model: row.model ? String(row.model) : undefined,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      messageCount: Number(row.message_count),
      userMessageCount: Number(row.user_message_count),
      assistantMessageCount: Number(row.assistant_message_count),
      toolCallCount: Number(row.tool_call_count),
      inputTokens: row.input_tokens != null ? Number(row.input_tokens) : undefined,
      outputTokens: row.output_tokens != null ? Number(row.output_tokens) : undefined,
      estimatedCostUsd: row.estimated_cost_usd != null ? Number(row.estimated_cost_usd) : undefined,
      storageBytes: Number(row.storage_bytes),
      sourcePath: String(row.source_path),
      resumeCommand: row.resume_command ? String(row.resume_command) : undefined,
      archived: Number(row.archived) === 1,
      expiresAt: row.expires_at != null ? Number(row.expires_at) : undefined,
      metadata,
    };
  }

  private mapMessageRow(row: Record<string, unknown>): NormalizedMessage {
    let toolCalls: ToolCallRecord[] | undefined;
    if (typeof row.tool_calls_json === 'string' && row.tool_calls_json) {
      try {
        toolCalls = JSON.parse(row.tool_calls_json) as ToolCallRecord[];
      } catch {
        // ignore
      }
    }
    return {
      seq: Number(row.seq),
      role: row.role as NormalizedMessage['role'],
      content: String(row.content),
      thinking: row.thinking ? String(row.thinking) : undefined,
      toolCalls,
      model: row.model ? String(row.model) : undefined,
      timestamp: row.timestamp != null ? Number(row.timestamp) : undefined,
      tokens: row.tokens != null ? Number(row.tokens) : undefined,
    };
  }

  listSessions(opts: SessionListOptions = {}): { total: number; sessions: NormalizedSession[] } {
    const where: string[] = [];
    const params: Array<string | number> = [];

    if (opts.harness) {
      const list = Array.isArray(opts.harness) ? opts.harness : [opts.harness];
      if (list.length > 0) {
        where.push(`harness IN (${list.map(() => '?').join(',')})`);
        params.push(...list);
      }
    }
    if (opts.projectKey) {
      where.push('project_key = ?');
      params.push(opts.projectKey);
    } else if (opts.project) {
      where.push('(LOWER(COALESCE(project_name, \'\')) LIKE ? OR LOWER(COALESCE(project_path, \'\')) LIKE ?)');
      const like = `%${opts.project.toLowerCase()}%`;
      params.push(like, like);
    }
    if (opts.q && opts.q.trim()) {
      const like = `%${opts.q.trim().toLowerCase()}%`;
      where.push('(LOWER(title) LIKE ? OR LOWER(preview) LIKE ? OR LOWER(COALESCE(project_name, \'\')) LIKE ?)');
      params.push(like, like, like);
    }
    if (opts.from != null) {
      where.push('updated_at >= ?');
      params.push(opts.from);
    }
    if (opts.to != null) {
      where.push('updated_at <= ?');
      params.push(opts.to);
    }
    if (opts.expiringOnly) {
      where.push('expires_at IS NOT NULL AND expires_at <= ?');
      params.push(Date.now() + 7 * 86_400_000);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const sortCol =
      opts.sort === 'created'
        ? 'created_at'
        : opts.sort === 'size'
          ? 'storage_bytes'
          : opts.sort === 'messages'
            ? 'message_count'
            : opts.sort === 'expires'
              ? 'expires_at'
              : opts.expiringOnly
                ? 'expires_at'
                : 'updated_at';
    const orderSql =
      opts.order === 'asc' || (opts.expiringOnly && !opts.order) ? 'ASC' : 'DESC';
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
    const offset = Math.max(opts.offset ?? 0, 0);

    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS c FROM sessions ${whereSql}`)
      .get(...params) as { c: number };

    const rows = this.db
      .prepare(`SELECT * FROM sessions ${whereSql} ORDER BY ${sortCol} ${orderSql} LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Array<Record<string, unknown>>;

    return {
      total: Number(totalRow.c),
      sessions: rows.map((r) => this.mapSessionRow(r)),
    };
  }

  getSessionDetail(
    id: string,
    opts: { includeSystem?: boolean; includeTools?: boolean } = {},
  ): SessionDetail | undefined {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    const session = this.mapSessionRow(row);

    const roleFilter: string[] = [];
    if (opts.includeSystem === false) roleFilter.push("role != 'system'");
    if (opts.includeTools === false) roleFilter.push("role != 'tool'");
    const roleSql = roleFilter.length > 0 ? `AND ${roleFilter.join(' AND ')}` : '';

    const msgRows = this.db
      .prepare(`SELECT * FROM messages WHERE session_id = ? ${roleSql} ORDER BY seq ASC`)
      .all(id) as Array<Record<string, unknown>>;

    const projectLinks = session.projectKey ? this.listProjectLinks(session.projectKey) : [];

    return {
      session,
      messages: msgRows.map((m) => this.mapMessageRow(m)),
      projectLinks,
    };
  }

  listProjectLinks(projectKey: string): ProjectLink[] {
    const rows = this.db
      .prepare('SELECT id, project_key, kind, label, url, created_at FROM project_links WHERE project_key = ? ORDER BY created_at DESC')
      .all(projectKey) as Array<{
      id: number;
      project_key: string;
      kind: string;
      label: string;
      url: string;
      created_at: number;
    }>;
    return rows.map((r) => ({
      id: Number(r.id),
      projectKey: r.project_key,
      kind: r.kind,
      label: r.label,
      url: r.url,
      createdAt: Number(r.created_at),
    }));
  }

  listProjects(opts: { sort?: 'updated' | 'size' | 'sessions' | 'name'; q?: string } = {}): ProjectSummary[] {
    const rows = this.db
      .prepare(`
        SELECT
          s.project_key,
          COALESCE(p.name, MAX(s.project_name), s.project_key) AS name,
          COALESCE(p.primary_path, MAX(s.project_path)) AS primary_path,
          p.repo_url,
          COUNT(*) AS session_count,
          SUM(s.message_count) AS message_count,
          SUM(s.storage_bytes) AS total_storage_bytes,
          MIN(s.created_at) AS oldest_at,
          MAX(s.updated_at) AS latest_at,
          GROUP_CONCAT(DISTINCT s.harness) AS harnesses_csv
        FROM sessions s
        LEFT JOIN projects p ON p.project_key = s.project_key
        WHERE s.project_key IS NOT NULL AND s.project_key != ''
        GROUP BY s.project_key
      `)
      .all() as Array<Record<string, unknown>>;

    const countRows = this.db
      .prepare(`
        SELECT project_key, harness, COUNT(*) AS cnt
        FROM sessions
        WHERE project_key IS NOT NULL AND project_key != ''
        GROUP BY project_key, harness
      `)
      .all() as Array<{ project_key: string; harness: HarnessId; cnt: number }>;

    const countsMap = new Map<string, Partial<Record<HarnessId, number>>>();
    for (const r of countRows) {
      let entry = countsMap.get(r.project_key);
      if (!entry) {
        entry = {};
        countsMap.set(r.project_key, entry);
      }
      entry[r.harness] = Number(r.cnt);
    }

    const linkRows = this.db
      .prepare('SELECT project_key, COUNT(*) AS cnt FROM project_links GROUP BY project_key')
      .all() as Array<{ project_key: string; cnt: number }>;
    const linkCountMap = new Map<string, number>();
    for (const r of linkRows) linkCountMap.set(r.project_key, Number(r.cnt));

    let summaries: ProjectSummary[] = rows.map((r) => {
      const key = String(r.project_key);
      const harnesses = String(r.harnesses_csv ?? '')
        .split(',')
        .filter(Boolean) as HarnessId[];
      return {
        projectKey: key,
        name: String(r.name),
        primaryPath: r.primary_path ? String(r.primary_path) : undefined,
        repoUrl: r.repo_url ? String(r.repo_url) : undefined,
        sessionCount: Number(r.session_count),
        messageCount: Number(r.message_count ?? 0),
        totalStorageBytes: Number(r.total_storage_bytes ?? 0),
        harnesses,
        harnessCounts: countsMap.get(key) ?? {},
        oldestAt: Number(r.oldest_at ?? 0),
        latestAt: Number(r.latest_at ?? 0),
        linkCount: linkCountMap.get(key) ?? 0,
      };
    });

    if (opts.q && opts.q.trim()) {
      const q = opts.q.trim().toLowerCase();
      summaries = summaries.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.projectKey.toLowerCase().includes(q) ||
          (p.primaryPath?.toLowerCase().includes(q) ?? false),
      );
    }

    switch (opts.sort) {
      case 'size':
        summaries.sort((a, b) => b.totalStorageBytes - a.totalStorageBytes);
        break;
      case 'sessions':
        summaries.sort((a, b) => b.sessionCount - a.sessionCount);
        break;
      case 'name':
        summaries.sort((a, b) => a.name.localeCompare(b.name));
        break;
      default:
        summaries.sort((a, b) => b.latestAt - a.latestAt);
    }

    return summaries;
  }

  getProjectDetail(projectKey: string): ProjectDetail | undefined {
    const project = this.listProjects().find((p) => p.projectKey === projectKey);
    if (!project) return undefined;

    const aliasRows = this.db
      .prepare('SELECT alias FROM project_aliases WHERE project_key = ?')
      .all(projectKey) as Array<{ alias: string }>;
    const links = this.listProjectLinks(projectKey);
    const { sessions } = this.listSessions({ projectKey, sort: 'updated', order: 'desc', limit: 500 });

    return {
      project,
      aliases: aliasRows.map((a) => a.alias),
      links,
      sessions,
    };
  }

  search(opts: {
    query: string;
    harness?: HarnessId;
    role?: string;
    projectKey?: string;
    from?: number;
    to?: number;
    limit?: number;
    offset?: number;
  }): SearchResult {
    const rawQuery = opts.query.trim();
    if (!rawQuery) {
      return { query: '', mode: 'fts_trigram', total: 0, hits: [] };
    }

    const terms = rawQuery.split(/\s+/).filter(Boolean);
    const useTrigramFts = terms.every((t) => [...t].length >= 3);
    const limit = Math.min(Math.max(opts.limit ?? 30, 1), 200);
    const offset = Math.max(opts.offset ?? 0, 0);

    const commonWhere: string[] = [];
    const commonParams: Array<string | number> = [];

    if (opts.harness) {
      commonWhere.push('s.harness = ?');
      commonParams.push(opts.harness);
    }
    if (opts.projectKey) {
      commonWhere.push('s.project_key = ?');
      commonParams.push(opts.projectKey);
    }
    if (opts.from != null) {
      commonWhere.push('s.updated_at >= ?');
      commonParams.push(opts.from);
    }
    if (opts.to != null) {
      commonWhere.push('s.updated_at <= ?');
      commonParams.push(opts.to);
    }

    const roleWhere =
      opts.role && opts.role !== 'all' ? 'AND m.role = ?' : '';
    const roleParams = opts.role && opts.role !== 'all' ? [opts.role] : [];

    const extraWhereSql = commonWhere.length > 0 ? `AND ${commonWhere.join(' AND ')}` : '';

    let hits: SearchHit[] = [];
    let total = 0;

    if (useTrigramFts) {
      const ftsQuery = terms.map(escapeFtsTerm).join(' AND ');
      try {
        const countRow = this.db
          .prepare(`
            SELECT COUNT(*) AS c
            FROM messages_fts f
            JOIN sessions s ON s.id = f.session_id
            JOIN messages m ON m.session_id = f.session_id AND m.seq = f.message_seq
            WHERE messages_fts MATCH ? ${roleWhere} ${extraWhereSql}
          `)
          .get(ftsQuery, ...roleParams, ...commonParams) as { c: number };
        total = Number(countRow.c);

        const rows = this.db
          .prepare(`
            SELECT
              s.id AS session_id,
              s.harness,
              s.variant,
              s.title AS session_title,
              s.project_key,
              s.project_name,
              s.storage_bytes,
              m.seq AS message_seq,
              m.role,
              m.timestamp,
              m.content,
              snippet(messages_fts, 3, '${SNIPPET_START}', '${SNIPPET_END}', '...', 24) AS snip,
              bm25(messages_fts) AS rank
            FROM messages_fts f
            JOIN sessions s ON s.id = f.session_id
            JOIN messages m ON m.session_id = f.session_id AND m.seq = f.message_seq
            WHERE messages_fts MATCH ? ${roleWhere} ${extraWhereSql}
            ORDER BY rank ASC, COALESCE(m.timestamp, s.updated_at) DESC
            LIMIT ? OFFSET ?
          `)
          .all(ftsQuery, ...roleParams, ...commonParams, limit, offset) as Array<Record<string, unknown>>;

        hits = rows.map((r) => ({
          sessionId: String(r.session_id),
          harness: r.harness as HarnessId,
          variant: r.variant ? String(r.variant) : undefined,
          sessionTitle: String(r.session_title),
          projectKey: r.project_key ? String(r.project_key) : undefined,
          projectName: r.project_name ? String(r.project_name) : undefined,
          messageSeq: Number(r.message_seq),
          role: r.role as SearchHit['role'],
          snippet:
            typeof r.snip === 'string' && r.snip.includes(SNIPPET_START)
              ? r.snip
              : buildContextSnippet(String(r.content ?? ''), terms),
          timestamp: r.timestamp != null ? Number(r.timestamp) : undefined,
          score: Number(r.rank ?? 0),
          storageBytes: Number(r.storage_bytes ?? 0),
        }));

        // Also surface session title/preview matches for sessions without messages
        if (offset === 0 && hits.length < limit && (!opts.role || opts.role === 'all')) {
          const seenSessionIds = new Set(hits.map((h) => h.sessionId));
          const sessRows = this.db
            .prepare(`
              SELECT s.id, s.harness, s.variant, s.title, s.preview, s.project_key, s.project_name, s.updated_at, s.storage_bytes
              FROM sessions_fts sf
              JOIN sessions s ON s.id = sf.session_id
              WHERE sessions_fts MATCH ? ${extraWhereSql}
              ORDER BY bm25(sessions_fts) ASC, s.updated_at DESC
              LIMIT ?
            `)
            .all(ftsQuery, ...commonParams, limit) as Array<Record<string, unknown>>;

          for (const r of sessRows) {
            const sid = String(r.id);
            if (seenSessionIds.has(sid)) continue;
            seenSessionIds.add(sid);
            hits.push({
              sessionId: sid,
              harness: r.harness as HarnessId,
              variant: r.variant ? String(r.variant) : undefined,
              sessionTitle: String(r.title),
              projectKey: r.project_key ? String(r.project_key) : undefined,
              projectName: r.project_name ? String(r.project_name) : undefined,
              messageSeq: -1,
              role: 'session',
              snippet: buildContextSnippet(`${String(r.title)} — ${String(r.preview)}`, terms),
              timestamp: Number(r.updated_at),
              score: 0,
              storageBytes: Number(r.storage_bytes ?? 0),
            });
            total += 1;
            if (hits.length >= limit) break;
          }
        }

        return { query: rawQuery, mode: 'fts_trigram', total, hits };
      } catch {
        // Fall through to safe substring search on any unexpected FTS syntax issue
      }
    }

    // Substring fallback (handles 1–2 char Japanese/English terms accurately)
    const termClauses = terms.map(() => 'INSTR(lower(m.content), lower(?)) > 0').join(' AND ');
    const countRow = this.db
      .prepare(`
        SELECT COUNT(*) AS c
        FROM messages m
        JOIN sessions s ON s.id = m.session_id
        WHERE ${termClauses} ${roleWhere} ${extraWhereSql}
      `)
      .get(...terms, ...roleParams, ...commonParams) as { c: number };
    total = Number(countRow.c);

    const rows = this.db
      .prepare(`
        SELECT
          s.id AS session_id,
          s.harness,
          s.variant,
          s.title AS session_title,
          s.project_key,
          s.project_name,
          s.storage_bytes,
          m.seq AS message_seq,
          m.role,
          m.timestamp,
          m.content
        FROM messages m
        JOIN sessions s ON s.id = m.session_id
        WHERE ${termClauses} ${roleWhere} ${extraWhereSql}
        ORDER BY COALESCE(m.timestamp, s.updated_at) DESC
        LIMIT ? OFFSET ?
      `)
      .all(...terms, ...roleParams, ...commonParams, limit, offset) as Array<Record<string, unknown>>;

    hits = rows.map((r) => ({
      sessionId: String(r.session_id),
      harness: r.harness as HarnessId,
      variant: r.variant ? String(r.variant) : undefined,
      sessionTitle: String(r.session_title),
      projectKey: r.project_key ? String(r.project_key) : undefined,
      projectName: r.project_name ? String(r.project_name) : undefined,
      messageSeq: Number(r.message_seq),
      role: r.role as SearchHit['role'],
      snippet: buildContextSnippet(String(r.content ?? ''), terms),
      timestamp: r.timestamp != null ? Number(r.timestamp) : undefined,
      score: 1,
      storageBytes: Number(r.storage_bytes ?? 0),
    }));

    if (offset === 0 && hits.length < limit && (!opts.role || opts.role === 'all')) {
      const seenSessionIds = new Set(hits.map((h) => h.sessionId));
      const sessTermClauses = terms
        .map(() => "(INSTR(lower(s.title || ' ' || s.preview || ' ' || COALESCE(s.project_name, '')), lower(?)) > 0)")
        .join(' AND ');
      const sessRows = this.db
        .prepare(`
          SELECT s.id, s.harness, s.variant, s.title, s.preview, s.project_key, s.project_name, s.updated_at, s.storage_bytes
          FROM sessions s
          WHERE ${sessTermClauses} ${extraWhereSql}
          ORDER BY s.updated_at DESC
          LIMIT ?
        `)
        .all(...terms, ...commonParams, limit) as Array<Record<string, unknown>>;

      for (const r of sessRows) {
        const sid = String(r.id);
        if (seenSessionIds.has(sid)) continue;
        seenSessionIds.add(sid);
        hits.push({
          sessionId: sid,
          harness: r.harness as HarnessId,
          variant: r.variant ? String(r.variant) : undefined,
          sessionTitle: String(r.title),
          projectKey: r.project_key ? String(r.project_key) : undefined,
          projectName: r.project_name ? String(r.project_name) : undefined,
          messageSeq: -1,
          role: 'session',
          snippet: buildContextSnippet(`${String(r.title)} — ${String(r.preview)}`, terms),
          timestamp: Number(r.updated_at),
          score: 1,
          storageBytes: Number(r.storage_bytes ?? 0),
        });
        total += 1;
        if (hits.length >= limit) break;
      }
    }

    return { query: rawQuery, mode: 'substring_fallback', total, hits };
  }

  getStats(): {
    totalSessions: number;
    totalMessages: number;
    totalProjects: number;
    totalStorageBytes: number;
    harnessCounts: Partial<Record<HarnessId, number>>;
    ageBuckets: DiskAgeBuckets;
    monthlyGrowth: DiskMonthlyBucket[];
  } {
    const totals = this.db
      .prepare(`
        SELECT
          COUNT(*) AS sessions,
          COALESCE(SUM(message_count), 0) AS messages,
          COALESCE(SUM(storage_bytes), 0) AS storage_bytes
        FROM sessions
      `)
      .get() as { sessions: number; messages: number; storage_bytes: number };

    const projRow = this.db
      .prepare("SELECT COUNT(DISTINCT project_key) AS c FROM sessions WHERE project_key IS NOT NULL AND project_key != ''")
      .get() as { c: number };

    const hRows = this.db
      .prepare('SELECT harness, COUNT(*) AS c FROM sessions GROUP BY harness')
      .all() as Array<{ harness: HarnessId; c: number }>;
    const harnessCounts: Partial<Record<HarnessId, number>> = {};
    for (const r of hRows) harnessCounts[r.harness] = Number(r.c);

    const now = Date.now();
    const d30 = now - 30 * 86_400_000;
    const d90 = now - 90 * 86_400_000;
    const d180 = now - 180 * 86_400_000;

    const sessionMeta = this.db
      .prepare('SELECT updated_at, storage_bytes FROM sessions')
      .all() as Array<{ updated_at: number; storage_bytes: number }>;

    const ageBuckets: DiskAgeBuckets = { lt30d: 0, d30to90: 0, d90to180: 0, gt180d: 0 };
    const monthMap = new Map<string, { bytes: number; count: number }>();

    for (const row of sessionMeta) {
      const ts = Number(row.updated_at);
      const bytes = Number(row.storage_bytes);
      if (ts >= d30) ageBuckets.lt30d += bytes;
      else if (ts >= d90) ageBuckets.d30to90 += bytes;
      else if (ts >= d180) ageBuckets.d90to180 += bytes;
      else ageBuckets.gt180d += bytes;

      if (ts > 0) {
        const dt = new Date(ts);
        const key = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
        const prev = monthMap.get(key) ?? { bytes: 0, count: 0 };
        prev.bytes += bytes;
        prev.count += 1;
        monthMap.set(key, prev);
      }
    }

    const monthlyGrowth: DiskMonthlyBucket[] = [];
    let cumulative = 0;
    for (const month of [...monthMap.keys()].sort()) {
      const entry = monthMap.get(month)!;
      cumulative += entry.bytes;
      monthlyGrowth.push({
        month,
        bytes: entry.bytes,
        cumulativeBytes: cumulative,
        fileCount: entry.count,
      });
    }

    return {
      totalSessions: Number(totals.sessions),
      totalMessages: Number(totals.messages),
      totalProjects: Number(projRow.c),
      totalStorageBytes: Number(totals.storage_bytes),
      harnessCounts,
      ageBuckets,
      monthlyGrowth,
    };
  }

  getProjectStorageSummaries(): ProjectStorageSummary[] {
    return this.listProjects({ sort: 'size' }).map((p) => ({
      projectKey: p.projectKey,
      projectName: p.name,
      projectPath: p.primaryPath,
      sessionCount: p.sessionCount,
      totalBytes: p.totalStorageBytes,
      harnesses: p.harnesses,
      lastUpdatedAt: p.latestAt,
    }));
  }

  recordCleanupHistory(entry: {
    executedAt?: number;
    action: 'cleanup' | 'export';
    itemCount: number;
    bytesFreed: number;
    exportDir?: string;
    summary: Record<string, unknown>;
  }): number {
    const res = this.db
      .prepare(`
        INSERT INTO cleanup_history (executed_at, action, item_count, bytes_freed, export_dir, summary_json)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        entry.executedAt ?? Date.now(),
        entry.action,
        entry.itemCount,
        entry.bytesFreed,
        entry.exportDir ?? null,
        JSON.stringify(entry.summary),
      );
    return Number(res.lastInsertRowid);
  }

  listCleanupHistory(limit = 30): CleanupHistoryEntry[] {
    const rows = this.db
      .prepare('SELECT id, executed_at, action, item_count, bytes_freed, export_dir, summary_json FROM cleanup_history ORDER BY executed_at DESC, id DESC LIMIT ?')
      .all(Math.min(Math.max(limit, 1), 200)) as Array<Record<string, unknown>>;
    return rows.map((r) => {
      let summary: Record<string, unknown> = {};
      try {
        summary = JSON.parse(String(r.summary_json ?? '{}')) as Record<string, unknown>;
      } catch {
        // ignore
      }
      return {
        id: Number(r.id),
        executedAt: Number(r.executed_at),
        action: r.action === 'export' ? 'export' : 'cleanup',
        itemCount: Number(r.item_count),
        bytesFreed: Number(r.bytes_freed),
        exportDir: r.export_dir ? String(r.export_dir) : undefined,
        summary,
      };
    });
  }
}
