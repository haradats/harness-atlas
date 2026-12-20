import fs from 'node:fs';
import path from 'node:path';
import type { PathEnv } from '../core/paths.js';
import { normalizeProjectIdentity } from '../core/paths.js';
import { sqliteGetColumns, sqliteTableExists, withReadOnlySqlite } from '../core/sqlite-reader.js';
import type {
  AdapterWarning,
  DiskCategory,
  HarnessDetection,
  HarnessDiskSpec,
  NormalizedMessage,
  ParsedSessionBundle,
  RetentionPolicy,
  SourceDescriptor,
  ToolCallRecord,
} from '../core/types.js';
import {
  cleanText,
  countMessageStats,
  extractPreview,
  extractTitleFromText,
  normalizeTimestampMs,
  safeJsonParse,
  statSafe,
  stringifyCompact,
  type HarnessAdapter,
} from './base.js';

function classifyCodexPath(rel: string): DiskCategory {
  const norm = rel.replace(/\\/g, '/').toLowerCase();
  const top = norm.split('/')[0];
  if (top === 'sessions' || top === 'archived_sessions' || top === 'history.jsonl') return 'chats';
  if (/\.sqlite(-wal|-shm)?$/.test(norm)) return 'databases';
  if (top === 'cache' || top === 'tmp' || top === '.tmp' || top === '.sandbox') return 'cache';
  if (top === 'log' || norm.endsWith('.log')) return 'logs';
  if (top === 'plugins' || top === 'skills') return 'runtime';
  return 'other';
}

function findLatestStateSqlite(codexRoot: string): string | undefined {
  if (!fs.existsSync(codexRoot)) return undefined;
  let files: string[];
  try {
    files = fs.readdirSync(codexRoot);
  } catch {
    return undefined;
  }
  const candidates = files
    .map((name) => {
      const m = name.match(/^state_(\d+)\.sqlite$/i);
      return m ? { name, version: Number(m[1]) } : undefined;
    })
    .filter((x): x is { name: string; version: number } => Boolean(x))
    .sort((a, b) => b.version - a.version);
  return candidates[0] ? path.join(codexRoot, candidates[0].name) : undefined;
}

function parseCodexRolloutJsonl(
  filePath: string,
  warnings: AdapterWarning[],
): {
  nativeId?: string;
  cwd?: string;
  gitBranch?: string;
  model?: string;
  createdAt?: number;
  updatedAt?: number;
  messages: NormalizedMessage[];
} {
  const messages: NormalizedMessage[] = [];
  const pendingCalls = new Map<string, ToolCallRecord>();
  let nativeId: string | undefined;
  let cwd: string | undefined;
  let gitBranch: string | undefined;
  let model: string | undefined;
  let createdAt: number | undefined;
  let updatedAt: number | undefined;
  let seq = 0;

  let raw = '';
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    warnings.push({
      harness: 'codex',
      path: filePath,
      code: 'READ_ERROR',
      message: err instanceof Error ? err.message : String(err),
    });
    return { messages };
  }

  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const obj = safeJsonParse<Record<string, unknown>>(line);
    if (!obj) {
      warnings.push({
        harness: 'codex',
        path: filePath,
        code: 'MALFORMED_LINE',
        message: `Skipped invalid JSON on line ${i + 1}`,
      });
      continue;
    }

    const ts = normalizeTimestampMs(obj.timestamp);
    if (ts) {
      if (!createdAt || ts < createdAt) createdAt = ts;
      if (!updatedAt || ts > updatedAt) updatedAt = ts;
    }

    const type = String(obj.type ?? '');
    const payload = (obj.payload && typeof obj.payload === 'object')
      ? (obj.payload as Record<string, unknown>)
      : obj;

    if (type === 'session_meta') {
      if (typeof payload.id === 'string') nativeId = payload.id;
      if (typeof payload.cwd === 'string') cwd = payload.cwd;
      if (typeof payload.model === 'string') model = payload.model;
      const git = payload.git as Record<string, unknown> | undefined;
      if (git && typeof git.branch === 'string') gitBranch = git.branch;
      continue;
    }

    if (type === 'turn_context') {
      if (typeof payload.cwd === 'string' && !cwd) cwd = payload.cwd;
      if (typeof payload.model === 'string') model = payload.model;
      continue;
    }

    if (type === 'response_item') {
      const pType = String(payload.type ?? '');
      if (pType === 'message') {
        const roleRaw = String(payload.role ?? 'assistant');
        const role: NormalizedMessage['role'] =
          roleRaw === 'user' ? 'user' : roleRaw === 'system' ? 'system' : 'assistant';
        const parts: string[] = [];
        if (typeof payload.content === 'string') {
          parts.push(payload.content);
        } else if (Array.isArray(payload.content)) {
          for (const item of payload.content) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as Record<string, unknown>;
            if (typeof rec.text === 'string') parts.push(rec.text);
          }
        }
        const text = cleanText(parts.join('\n\n'));
        if (text) {
          messages.push({ seq: seq++, role, content: text, model: role === 'assistant' ? model : undefined, timestamp: ts });
        }
      } else if (pType === 'reasoning') {
        const summary = Array.isArray(payload.summary)
          ? payload.summary
              .map((s) => (s && typeof s === 'object' ? String((s as Record<string, unknown>).text ?? '') : ''))
              .filter(Boolean)
              .join('\n')
          : '';
        if (summary && messages.length > 0 && messages[messages.length - 1].role === 'assistant') {
          const prev = messages[messages.length - 1];
          prev.thinking = prev.thinking ? `${prev.thinking}\n\n${summary}` : summary;
        }
      } else if (pType === 'function_call') {
        const tc: ToolCallRecord = {
          id: typeof payload.call_id === 'string' ? payload.call_id : undefined,
          name: typeof payload.name === 'string' ? payload.name : 'function_call',
          input: payload.arguments !== undefined ? stringifyCompact(payload.arguments) : undefined,
        };
        if (tc.id) pendingCalls.set(tc.id, tc);
        messages.push({
          seq: seq++,
          role: 'assistant',
          content: '',
          toolCalls: [tc],
          model,
          timestamp: ts,
        });
      } else if (pType === 'function_call_output') {
        const callId = typeof payload.call_id === 'string' ? payload.call_id : undefined;
        const output = payload.output !== undefined ? stringifyCompact(payload.output, 8000) : '';
        const target = callId ? pendingCalls.get(callId) : undefined;
        if (target) {
          target.output = output;
        } else if (output.trim()) {
          messages.push({ seq: seq++, role: 'tool', content: output, timestamp: ts });
        }
      }
      continue;
    }

    if (type === 'event_msg' && messages.length === 0) {
      if (payload.type === 'user_message' && typeof payload.message === 'string') {
        messages.push({ seq: seq++, role: 'user', content: cleanText(payload.message), timestamp: ts });
      }
    }
  }

  return { nativeId, cwd, gitBranch, model, createdAt, updatedAt, messages };
}

export class CodexAdapter implements HarnessAdapter {
  readonly id = 'codex' as const;
  readonly displayName = 'Codex CLI';

  detect(env: PathEnv): HarnessDetection {
    const root = path.join(env.homeDir, '.codex');
    const exists = fs.existsSync(root);
    return {
      id: this.id,
      displayName: this.displayName,
      detected: exists,
      roots: exists ? [root] : [],
    };
  }

  getRetentionPolicy(_env: PathEnv): RetentionPolicy {
    return {
      mode: 'unlimited',
      source: 'documented',
      verifiedAt: '2026-12',
      cleanupCommand: 'codex delete <session-id>',
      configSnippet: 'codex delete <session-id>\ncodex archive <session-id>',
      prunedItemsEn: 'None automatically (sessions accumulate indefinitely)',
      prunedItemsJa: '自動削除なし（sessions が無期限に蓄積）',
      keptItemsEn: 'All rollout JSONLs & state_*.sqlite until manually deleted',
      keptItemsJa: '手動削除まで全 rollout JSONL と state_*.sqlite を保持',
      summaryEn: 'Retained locally indefinitely. Prefer "codex delete <id>" over manual rm to keep state_*.sqlite consistent.',
      summaryJa: 'ローカル無期限保持。削除は "codex delete <id>" 推奨（手動削除は state_*.sqlite と不整合の恐れ）',
    };
  }

  getDiskRules(env: PathEnv): HarnessDiskSpec {
    return {
      harness: this.id,
      displayName: this.displayName,
      rules: [
        {
          rootPath: path.join(env.homeDir, '.codex'),
          label: '~/.codex',
          classify: (rel) => classifyCodexPath(rel),
        },
      ],
    };
  }

  async scanSources(env: PathEnv): Promise<SourceDescriptor[]> {
    const root = path.join(env.homeDir, '.codex');
    if (!fs.existsSync(root)) return [];

    const sources: SourceDescriptor[] = [];
    const stateDb = findLatestStateSqlite(root);
    if (stateDb) {
      const st = statSafe(stateDb);
      const walSt = statSafe(`${stateDb}-wal`);
      if (st) {
        sources.push({
          sourceKey: `codex:state-db:${path.basename(stateDb)}`,
          harness: this.id,
          kind: 'sqlite_db',
          path: stateDb,
          mtimeMs: Math.max(st.mtimeMs, walSt?.mtimeMs ?? 0),
          sizeBytes: st.size + (walSt?.size ?? 0),
        });
      }
    }

    const walkRollouts = (dir: string, archived: boolean): void => {
      if (!fs.existsSync(dir)) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.isSymbolicLink()) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          walkRollouts(full, archived);
        } else if (e.isFile() && e.name.endsWith('.jsonl')) {
          const st = statSafe(full);
          if (!st) continue;
          sources.push({
            sourceKey: `codex:rollout:${path.relative(root, full).replace(/\\/g, '/')}`,
            harness: this.id,
            kind: 'file',
            path: full,
            mtimeMs: st.mtimeMs,
            sizeBytes: st.size,
            extra: { archived },
          });
        }
      }
    };

    walkRollouts(path.join(root, 'sessions'), false);
    walkRollouts(path.join(root, 'archived_sessions'), true);

    return sources;
  }

  async parseSource(
    source: SourceDescriptor,
    env: PathEnv,
    warnings: AdapterWarning[],
  ): Promise<ParsedSessionBundle[]> {
    if (source.kind === 'sqlite_db') {
      return withReadOnlySqlite(source.path, (db) => {
        if (!sqliteTableExists(db, 'threads')) return [];
        const cols = sqliteGetColumns(db, 'threads');
        const pick = (name: string) => (cols.has(name) ? name : `NULL AS ${name}`);
        const rows = db
          .prepare(`
            SELECT
              ${pick('id')},
              ${pick('rollout_path')},
              ${pick('created_at')},
              ${pick('created_at_ms')},
              ${pick('updated_at')},
              ${pick('updated_at_ms')},
              ${pick('cwd')},
              ${pick('title')},
              ${pick('name')},
              ${pick('preview')},
              ${pick('first_user_message')},
              ${pick('model')},
              ${pick('tokens_used')},
              ${pick('git_branch')},
              ${pick('archived')}
            FROM threads
          `)
          .all() as Array<Record<string, unknown>>;

        const bundles: ParsedSessionBundle[] = [];
        for (const r of rows) {
          const id = String(r.id ?? '').trim();
          if (!id) continue;
          const rolloutPath = typeof r.rollout_path === 'string' ? r.rollout_path : '';
          const hasRollout = Boolean(rolloutPath && fs.existsSync(rolloutPath));
          const parsedRollout = hasRollout
            ? parseCodexRolloutJsonl(rolloutPath, warnings)
            : { messages: [] as NormalizedMessage[] };

          const messages = parsedRollout.messages;
          const rawTitle = String(r.name || r.title || r.first_user_message || r.preview || '').trim();
          const firstUser = messages.find((m) => m.role === 'user')?.content;
          const title = extractTitleFromText(rawTitle || firstUser || '', `Codex Thread ${id.slice(0, 8)}`);
          const preview = extractPreview(String(r.preview || r.first_user_message || firstUser || title));
          const cwd = String(r.cwd || parsedRollout.cwd || '').trim() || undefined;
          const identity = normalizeProjectIdentity(cwd, env.platform);

          const createdAt =
            normalizeTimestampMs(r.created_at_ms) ??
            normalizeTimestampMs(r.created_at) ??
            parsedRollout.createdAt ??
            Math.round(source.mtimeMs);
          const updatedAt =
            normalizeTimestampMs(r.updated_at_ms) ??
            normalizeTimestampMs(r.updated_at) ??
            parsedRollout.updatedAt ??
            createdAt;

          const rolloutSt = hasRollout ? statSafe(rolloutPath) : undefined;
          const stats = countMessageStats(messages);

          bundles.push({
            session: {
              id: `codex:${id}`,
              harness: this.id,
              sourceKind: 'local_harness',
              nativeId: id,
              title,
              preview,
              projectKey: identity?.projectKey,
              projectPath: identity?.projectPath,
              projectName: identity?.projectName,
              gitBranch: typeof r.git_branch === 'string' && r.git_branch ? r.git_branch : parsedRollout.gitBranch,
              model: typeof r.model === 'string' && r.model ? r.model : parsedRollout.model,
              createdAt,
              updatedAt,
              ...stats,
              inputTokens: typeof r.tokens_used === 'number' && r.tokens_used > 0 ? r.tokens_used : undefined,
              storageBytes: rolloutSt?.size ?? 0,
              sourcePath: hasRollout ? rolloutPath : source.path,
              resumeCommand: `codex resume ${id}`,
              archived: Number(r.archived ?? 0) === 1,
            },
            messages,
          });
        }
        return bundles;
      });
    }

    // Standalone rollout JSONL file
    const parsed = parseCodexRolloutJsonl(source.path, warnings);
    if (parsed.messages.length === 0) return [];
    const baseName = path.basename(source.path, '.jsonl');
    const id = parsed.nativeId || baseName;
    const identity = normalizeProjectIdentity(parsed.cwd, env.platform);
    const firstUser = parsed.messages.find((m) => m.role === 'user')?.content ?? '';
    const title = extractTitleFromText(firstUser, `Codex Session ${id.slice(0, 8)}`);
    const preview = extractPreview(firstUser || title);
    const stats = countMessageStats(parsed.messages);
    const fallbackTime = Math.round(source.mtimeMs);

    return [
      {
        session: {
          id: `codex:${id}`,
          harness: this.id,
          sourceKind: 'local_harness',
          nativeId: id,
          title,
          preview,
          projectKey: identity?.projectKey,
          projectPath: identity?.projectPath,
          projectName: identity?.projectName,
          gitBranch: parsed.gitBranch,
          model: parsed.model,
          createdAt: parsed.createdAt ?? fallbackTime,
          updatedAt: parsed.updatedAt ?? fallbackTime,
          ...stats,
          storageBytes: source.sizeBytes,
          sourcePath: source.path,
          resumeCommand: `codex resume ${id}`,
          archived: Boolean(source.extra?.archived),
        },
        messages: parsed.messages,
      },
    ];
  }
}
