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

function getHermesRoots(env: PathEnv): Array<{ path: string; label: string }> {
  const candidates = [
    { path: path.join(env.localAppDataDir, 'hermes'), label: '%LOCALAPPDATA%/hermes' },
    { path: path.join(env.homeDir, '.hermes'), label: '~/.hermes' },
  ];
  const seen = new Set<string>();
  return candidates.filter((c) => {
    const key = path.resolve(c.path).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function classifyHermesPath(rel: string): DiskCategory {
  const norm = rel.replace(/\\/g, '/').toLowerCase();
  const segments = norm.split('/');
  const top = segments[0];

  // Backup folders/builds (including nested win-unpacked.bak and *.bak)
  if (
    top === 'backups' ||
    top === '.curator_backups' ||
    segments.some((s) => s.endsWith('.bak'))
  ) {
    return 'snapshots';
  }
  if (top === 'sessions' || top === '.hermes_history') return 'chats';
  if (/\.db(-wal|-shm)?$/.test(norm) && !norm.includes('/')) return 'databases';
  if (
    top === 'cache' ||
    top === 'audio_cache' ||
    top === 'image_cache' ||
    top === 'images' ||
    top === 'bootstrap-cache' ||
    top === 'pastes'
  ) {
    return 'cache';
  }
  if (top === 'logs' || norm.endsWith('.log')) return 'logs';
  if (
    top === 'hermes-agent' ||
    top === 'tools' ||
    top === 'node' ||
    top === 'bin' ||
    top === 'runtime' ||
    top === 'desktop' ||
    top === 'desktop-plugins' ||
    top === 'installs' ||
    top === 'plugins' ||
    top === 'skills' ||
    top === 'hermes-setup.exe'
  ) {
    return 'runtime';
  }
  return 'other';
}

export class HermesAdapter implements HarnessAdapter {
  readonly id = 'hermes' as const;
  readonly displayName = 'Hermes';

  detect(env: PathEnv): HarnessDetection {
    const roots = getHermesRoots(env)
      .filter((r) => fs.existsSync(r.path))
      .map((r) => r.path);
    return {
      id: this.id,
      displayName: this.displayName,
      detected: roots.length > 0,
      roots,
    };
  }

  getRetentionPolicy(_env: PathEnv): RetentionPolicy {
    return {
      mode: 'unlimited',
      source: 'documented',
      verifiedAt: '2026-12',
      prunedItemsEn: 'None automatically (state.db, caches, logs, and .bak builds accumulate)',
      prunedItemsJa: '自動削除なし（state.db・キャッシュ・ログ・.bak ビルドが蓄積）',
      keptItemsEn: 'state.db sessions/messages, runtime tools, backups',
      keptItemsJa: 'state.db の会話履歴、ツール本体、バックアップ',
      summaryEn: 'Retained locally in state.db; bundled runtimes, caches, logs, and .bak builds accumulate.',
      summaryJa: 'state.db に無期限保持。ツール本体・キャッシュ・ログ・.bak ビルドが蓄積します。',
    };
  }

  getDiskRules(env: PathEnv): HarnessDiskSpec {
    return {
      harness: this.id,
      displayName: this.displayName,
      rules: getHermesRoots(env).map((r) => ({
        rootPath: r.path,
        label: r.label,
        classify: (rel) => classifyHermesPath(rel),
      })),
    };
  }

  async scanSources(env: PathEnv): Promise<SourceDescriptor[]> {
    const sources: SourceDescriptor[] = [];
    for (const root of getHermesRoots(env)) {
      const stateDb = path.join(root.path, 'state.db');
      const st = statSafe(stateDb);
      if (!st) continue;
      const walSt = statSafe(`${stateDb}-wal`);
      sources.push({
        sourceKey: `hermes:state-db:${path.resolve(stateDb).toLowerCase()}`,
        harness: this.id,
        kind: 'sqlite_db',
        path: stateDb,
        mtimeMs: Math.max(st.mtimeMs, walSt?.mtimeMs ?? 0),
        sizeBytes: st.size + (walSt?.size ?? 0),
      });
    }
    return sources;
  }

  async parseSource(
    source: SourceDescriptor,
    env: PathEnv,
    _warnings: AdapterWarning[],
  ): Promise<ParsedSessionBundle[]> {
    return withReadOnlySqlite(source.path, (db) => {
      if (!sqliteTableExists(db, 'sessions')) return [];
      const sCols = sqliteGetColumns(db, 'sessions');
      const pickS = (col: string) => (sCols.has(col) ? col : `NULL AS ${col}`);

      const sessionRows = db
        .prepare(`
          SELECT
            ${pickS('id')},
            ${pickS('source')},
            ${pickS('display_name')},
            ${pickS('title')},
            ${pickS('model')},
            ${pickS('started_at')},
            ${pickS('ended_at')},
            ${pickS('last_activity_at')},
            ${pickS('cwd')},
            ${pickS('git_branch')},
            ${pickS('git_repo_root')},
            ${pickS('input_tokens')},
            ${pickS('output_tokens')},
            ${pickS('estimated_cost_usd')},
            ${pickS('actual_cost_usd')},
            ${pickS('archived')}
          FROM sessions
        `)
        .all() as Array<Record<string, unknown>>;

      const messagesBySession = new Map<string, Array<Record<string, unknown>>>();
      if (sqliteTableExists(db, 'messages')) {
        const mCols = sqliteGetColumns(db, 'messages');
        const pickM = (col: string) => (mCols.has(col) ? col : `NULL AS ${col}`);
        const orderExpr = mCols.has('display_order') ? 'COALESCE(display_order, id) ASC, id ASC' : 'id ASC';
        const mRows = db
          .prepare(`
            SELECT
              ${pickM('id')},
              ${pickM('session_id')},
              ${pickM('role')},
              ${pickM('content')},
              ${pickM('tool_call_id')},
              ${pickM('tool_calls')},
              ${pickM('tool_name')},
              ${pickM('timestamp')},
              ${pickM('token_count')},
              ${pickM('reasoning')},
              ${pickM('reasoning_content')}
            FROM messages
            ORDER BY ${orderExpr}
          `)
          .all() as Array<Record<string, unknown>>;

        for (const m of mRows) {
          const sid = String(m.session_id ?? '');
          if (!sid) continue;
          let arr = messagesBySession.get(sid);
          if (!arr) {
            arr = [];
            messagesBySession.set(sid, arr);
          }
          arr.push(m);
        }
      }

      const bundles: ParsedSessionBundle[] = [];
      for (const s of sessionRows) {
        const nativeId = String(s.id ?? '').trim();
        if (!nativeId) continue;

        const rawMsgs = messagesBySession.get(nativeId) ?? [];
        const messages: NormalizedMessage[] = [];
        const pendingToolCalls = new Map<string, ToolCallRecord>();
        let estBytes = 0;
        let seq = 0;

        for (const m of rawMsgs) {
          const roleRaw = String(m.role ?? 'assistant').toLowerCase();
          const content = typeof m.content === 'string' ? cleanText(m.content) : '';
          const thinking =
            (typeof m.reasoning_content === 'string' && cleanText(m.reasoning_content)) ||
            (typeof m.reasoning === 'string' && cleanText(m.reasoning)) ||
            undefined;
          const ts = normalizeTimestampMs(m.timestamp);
          const tokens = typeof m.token_count === 'number' ? m.token_count : undefined;

          estBytes += Buffer.byteLength(content, 'utf8') + (thinking ? Buffer.byteLength(thinking, 'utf8') : 0);

          if (roleRaw === 'tool') {
            const callId = typeof m.tool_call_id === 'string' ? m.tool_call_id : undefined;
            const target = callId ? pendingToolCalls.get(callId) : undefined;
            if (target) {
              target.output = stringifyCompact(content, 8000);
              continue;
            }
            if (!content) continue;
            messages.push({
              seq: seq++,
              role: 'tool',
              content,
              timestamp: ts,
              tokens,
            });
            continue;
          }

          const toolCalls: ToolCallRecord[] = [];
          if (typeof m.tool_calls === 'string' && m.tool_calls.trim()) {
            const parsedCalls = safeJsonParse<unknown>(m.tool_calls);
            if (Array.isArray(parsedCalls)) {
              for (const tcRaw of parsedCalls) {
                if (!tcRaw || typeof tcRaw !== 'object') continue;
                const tcObj = tcRaw as Record<string, unknown>;
                const fn = tcObj.function && typeof tcObj.function === 'object'
                  ? (tcObj.function as Record<string, unknown>)
                  : undefined;
                const rec: ToolCallRecord = {
                  id: typeof tcObj.id === 'string' ? tcObj.id : undefined,
                  name: String(fn?.name ?? tcObj.name ?? 'tool'),
                  input: fn?.arguments !== undefined
                    ? stringifyCompact(fn.arguments)
                    : tcObj.arguments !== undefined
                      ? stringifyCompact(tcObj.arguments)
                      : undefined,
                };
                toolCalls.push(rec);
                if (rec.id) pendingToolCalls.set(rec.id, rec);
              }
            }
          }

          if (!content && !thinking && toolCalls.length === 0) continue;

          const role: NormalizedMessage['role'] =
            roleRaw === 'user' ? 'user' : roleRaw === 'system' ? 'system' : 'assistant';

          messages.push({
            seq: seq++,
            role,
            content,
            thinking,
            toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
            model: role === 'assistant' && typeof s.model === 'string' ? s.model : undefined,
            timestamp: ts,
            tokens,
          });
        }

        const firstUser = messages.find((m) => m.role === 'user')?.content;
        const rawTitle = String(s.title || s.display_name || firstUser || '').trim();
        const title = extractTitleFromText(rawTitle, `Hermes Session ${nativeId.slice(0, 8)}`);
        const preview = extractPreview(firstUser || rawTitle || title);

        const rawProj = String(s.git_repo_root || s.cwd || '').trim() || undefined;
        const identity = normalizeProjectIdentity(rawProj, env.platform);

        const createdAt =
          normalizeTimestampMs(s.started_at) ??
          messages[0]?.timestamp ??
          Math.round(source.mtimeMs);
        const updatedAt =
          normalizeTimestampMs(s.last_activity_at) ??
          normalizeTimestampMs(s.ended_at) ??
          messages[messages.length - 1]?.timestamp ??
          createdAt;

        const cost =
          typeof s.actual_cost_usd === 'number' && s.actual_cost_usd > 0
            ? s.actual_cost_usd
            : typeof s.estimated_cost_usd === 'number' && s.estimated_cost_usd > 0
              ? s.estimated_cost_usd
              : undefined;

        const stats = countMessageStats(messages);

        bundles.push({
          session: {
            id: `hermes:${nativeId}`,
            harness: this.id,
            sourceKind: 'local_harness',
            variant: typeof s.source === 'string' && s.source ? s.source : undefined,
            nativeId,
            title,
            preview,
            projectKey: identity?.projectKey,
            projectPath: identity?.projectPath,
            projectName: identity?.projectName,
            gitBranch: typeof s.git_branch === 'string' && s.git_branch ? s.git_branch : undefined,
            model: typeof s.model === 'string' && s.model ? s.model : undefined,
            createdAt,
            updatedAt,
            ...stats,
            inputTokens: typeof s.input_tokens === 'number' ? s.input_tokens : undefined,
            outputTokens: typeof s.output_tokens === 'number' ? s.output_tokens : undefined,
            estimatedCostUsd: cost,
            storageBytes: estBytes,
            sourcePath: source.path,
            archived: Number(s.archived ?? 0) === 1,
          },
          messages,
        });
      }

      return bundles;
    });
  }
}
