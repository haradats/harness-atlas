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
  computeDirBytesSync,
  countMessageStats,
  extractPreview,
  extractTitleFromText,
  normalizeTimestampMs,
  safeJsonParse,
  statSafe,
  stringifyCompact,
  type HarnessAdapter,
} from './base.js';

interface AgyVariantConfig {
  variant: 'desktop' | 'cli';
  label: string;
  rootDir: string;
}

function getAgyVariants(env: PathEnv): AgyVariantConfig[] {
  const geminiRoot = path.join(env.homeDir, '.gemini');
  return [
    { variant: 'desktop', label: '~/.gemini/antigravity', rootDir: path.join(geminiRoot, 'antigravity') },
    { variant: 'cli', label: '~/.gemini/antigravity-cli', rootDir: path.join(geminiRoot, 'antigravity-cli') },
  ];
}

function classifyAgyPath(rel: string): DiskCategory {
  const norm = rel.replace(/\\/g, '/').toLowerCase();
  const top = norm.split('/')[0];
  if (top === 'brain' || top === 'conversations' || top === 'annotations' || top === 'history.jsonl') {
    return 'chats';
  }
  if (top.startsWith('conversation_summaries.db')) return 'databases';
  if (top === 'media_cas' || top === 'cache' || top === 'persistent_terminals') return 'cache';
  if (top === 'log' || top === 'logs' || top === 'crashes' || norm.endsWith('.log')) return 'logs';
  if (
    top === 'bin' ||
    top === 'lib' ||
    top === 'builtin' ||
    top === 'plugin_bin' ||
    top === 'plugin_cli_shims' ||
    top === 'plugin_data' ||
    top === 'secplugins'
  ) {
    return 'runtime';
  }
  return 'other';
}

function stripAgyUserWrappers(raw: string): string {
  // Prefer inner <USER_REQUEST>...</USER_REQUEST> if present
  const matches = [...raw.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g)];
  if (matches.length > 0) {
    return cleanText(matches.map((m) => m[1].trim()).filter(Boolean).join('\n\n'));
  }
  return cleanText(
    raw
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
      .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, ''),
  );
}

function parseTranscriptJsonl(
  logsDir: string,
  warnings: AdapterWarning[],
): {
  messages: NormalizedMessage[];
  model?: string;
  inputTokens: number;
  outputTokens: number;
  hasTokens: boolean;
  createdAt?: number;
  updatedAt?: number;
} {
  const compactPath = path.join(logsDir, 'transcript.jsonl');
  const fullPath = path.join(logsDir, 'transcript_full.jsonl');
  const primaryPath = fs.existsSync(compactPath) ? compactPath : fullPath;

  const messages: NormalizedMessage[] = [];
  let model: string | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let hasTokens = false;
  let createdAt: number | undefined;
  let updatedAt: number | undefined;

  if (!fs.existsSync(primaryPath)) {
    return { messages, inputTokens, outputTokens, hasTokens };
  }

  let fullLines: string[] | undefined;
  const loadFullLine = (idx: number): Record<string, unknown> | undefined => {
    if (primaryPath === fullPath || !fs.existsSync(fullPath)) return undefined;
    if (!fullLines) {
      try {
        fullLines = fs.readFileSync(fullPath, 'utf8').split(/\r?\n/);
      } catch {
        fullLines = [];
      }
    }
    const fl = fullLines[idx];
    return fl ? safeJsonParse<Record<string, unknown>>(fl) : undefined;
  };

  let raw = '';
  try {
    raw = fs.readFileSync(primaryPath, 'utf8');
  } catch (err) {
    warnings.push({
      harness: 'antigravity',
      path: primaryPath,
      code: 'READ_ERROR',
      message: err instanceof Error ? err.message : String(err),
    });
    return { messages, inputTokens, outputTokens, hasTokens };
  }

  const lines = raw.split(/\r?\n/);
  let seq = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let obj = safeJsonParse<Record<string, unknown>>(line);
    if (!obj) {
      warnings.push({
        harness: 'antigravity',
        path: primaryPath,
        code: 'MALFORMED_LINE',
        message: `Skipped invalid JSON on line ${i + 1}`,
      });
      continue;
    }

    if (Array.isArray(obj.truncated_fields) && obj.truncated_fields.length > 0) {
      const fullObj = loadFullLine(i);
      if (fullObj) obj = fullObj;
    }

    const ts = normalizeTimestampMs(obj.created_at);
    if (ts) {
      if (!createdAt || ts < createdAt) createdAt = ts;
      if (!updatedAt || ts > updatedAt) updatedAt = ts;
    }

    const type = String(obj.type ?? '');
    const source = String(obj.source ?? '');

    if (type === 'USER_INPUT' && source === 'USER_EXPLICIT') {
      const rawContent = typeof obj.content === 'string' ? obj.content : '';
      const cleaned = stripAgyUserWrappers(rawContent);
      if (cleaned) {
        messages.push({ seq: seq++, role: 'user', content: cleaned, timestamp: ts });
      }
      continue;
    }

    if (type === 'PLANNER_RESPONSE' || source === 'MODEL') {
      if (typeof obj.model === 'string' && obj.model) model = obj.model;
      if (typeof obj.input_tokens === 'number') {
        inputTokens += obj.input_tokens;
        hasTokens = true;
      }
      if (typeof obj.output_tokens === 'number') {
        outputTokens += obj.output_tokens;
        hasTokens = true;
      }

      const content = typeof obj.content === 'string' ? cleanText(obj.content) : '';
      const thinking = typeof obj.thinking === 'string' ? cleanText(obj.thinking) || undefined : undefined;
      const toolCalls: ToolCallRecord[] = [];
      if (Array.isArray(obj.tool_calls)) {
        for (const tcRaw of obj.tool_calls) {
          if (!tcRaw || typeof tcRaw !== 'object') continue;
          const tc = tcRaw as Record<string, unknown>;
          toolCalls.push({
            id: typeof tc.id === 'string' ? tc.id : undefined,
            name: typeof tc.name === 'string' ? tc.name : 'tool',
            input: tc.args !== undefined ? stringifyCompact(tc.args) : undefined,
          });
        }
      }

      if (content || thinking || toolCalls.length > 0) {
        messages.push({
          seq: seq++,
          role: 'assistant',
          content,
          thinking,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
          model: typeof obj.model === 'string' ? obj.model : undefined,
          timestamp: ts,
          tokens:
            typeof obj.input_tokens === 'number' || typeof obj.output_tokens === 'number'
              ? Number(obj.input_tokens ?? 0) + Number(obj.output_tokens ?? 0)
              : undefined,
        });
      }
    }
  }

  return { messages, model, inputTokens, outputTokens, hasTokens, createdAt, updatedAt };
}

function computeConvStorageBytes(rootDir: string, convId: string): { bytes: number; maxMtimeMs: number } {
  let bytes = 0;
  let maxMtimeMs = 0;

  const brainDir = path.join(rootDir, 'brain', convId);
  if (fs.existsSync(brainDir)) {
    const info = computeDirBytesSync(brainDir);
    bytes += info.bytes;
    if (info.maxMtimeMs > maxMtimeMs) maxMtimeMs = info.maxMtimeMs;
  }

  const convDir = path.join(rootDir, 'conversations');
  for (const suffix of ['.db', '.db-wal', '.db-shm', '.pb']) {
    const fp = path.join(convDir, `${convId}${suffix}`);
    const st = statSafe(fp);
    if (st && st.isFile()) {
      bytes += st.size;
      if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
    }
  }

  return { bytes, maxMtimeMs };
}

export class AntigravityAdapter implements HarnessAdapter {
  readonly id = 'antigravity' as const;
  readonly displayName = 'Antigravity (AGY)';

  detect(env: PathEnv): HarnessDetection {
    const roots = getAgyVariants(env)
      .filter((v) => fs.existsSync(v.rootDir))
      .map((v) => v.rootDir);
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
      prunedItemsEn: 'None automatically (brain, media_cas, and cache grow indefinitely)',
      prunedItemsJa: '自動削除なし（brain・media_cas・cache が単調増加）',
      keptItemsEn: 'All brain transcripts, conversation DBs, media_cas',
      keptItemsJa: '全 brain ログ、conversations DB、media_cas',
      summaryEn: 'Retained locally indefinitely. Brain transcripts, media_cas, and caches grow monotonically.',
      summaryJa: 'ローカル無期限保持。brain・media_cas・cache が単調増加します。',
    };
  }

  getDiskRules(env: PathEnv): HarnessDiskSpec {
    return {
      harness: this.id,
      displayName: this.displayName,
      rules: getAgyVariants(env).map((v) => ({
        rootPath: v.rootDir,
        label: v.label,
        classify: (rel) => classifyAgyPath(rel),
      })),
    };
  }

  async scanSources(env: PathEnv): Promise<SourceDescriptor[]> {
    const sources: SourceDescriptor[] = [];

    for (const v of getAgyVariants(env)) {
      if (!fs.existsSync(v.rootDir)) continue;

      const summaryDb = path.join(v.rootDir, 'conversation_summaries.db');
      const dbSt = statSafe(summaryDb);
      const walSt = statSafe(`${summaryDb}-wal`);
      const brainDir = path.join(v.rootDir, 'brain');
      const brainIds = new Set<string>();

      let maxTranscriptMtime = 0;
      let totalBrainSize = 0;
      if (fs.existsSync(brainDir)) {
        try {
          for (const d of fs.readdirSync(brainDir, { withFileTypes: true })) {
            if (!d.isDirectory()) continue;
            brainIds.add(d.name);
            const tPath = path.join(brainDir, d.name, '.system_generated', 'logs', 'transcript.jsonl');
            const st = statSafe(tPath);
            if (st) {
              totalBrainSize += st.size;
              if (st.mtimeMs > maxTranscriptMtime) maxTranscriptMtime = st.mtimeMs;
            }
          }
        } catch {
          // ignore
        }
      }

      const convDir = path.join(v.rootDir, 'conversations');
      let convCountSize = 0;
      if (fs.existsSync(convDir)) {
        try {
          for (const f of fs.readdirSync(convDir)) {
            const st = statSafe(path.join(convDir, f));
            if (st && st.isFile()) convCountSize += st.size;
          }
        } catch {
          // ignore
        }
      }

      if (dbSt || brainIds.size > 0) {
        sources.push({
          sourceKey: `antigravity:${v.variant}`,
          harness: this.id,
          kind: 'composite',
          path: v.rootDir,
          variant: v.variant,
          mtimeMs: Math.max(dbSt?.mtimeMs ?? 0, walSt?.mtimeMs ?? 0, maxTranscriptMtime),
          sizeBytes: (dbSt?.size ?? 0) + (walSt?.size ?? 0) + totalBrainSize + convCountSize,
          extra: { rootDir: v.rootDir, variant: v.variant },
        });
      }
    }

    return sources;
  }

  async parseSource(
    source: SourceDescriptor,
    env: PathEnv,
    warnings: AdapterWarning[],
  ): Promise<ParsedSessionBundle[]> {
    const rootDir = String(source.extra?.rootDir ?? source.path);
    const variant = String(source.extra?.variant ?? source.variant ?? 'desktop') as 'desktop' | 'cli';
    const summaryDbPath = path.join(rootDir, 'conversation_summaries.db');

    const summaryMap = new Map<string, Record<string, unknown>>();
    if (fs.existsSync(summaryDbPath)) {
      try {
        withReadOnlySqlite(summaryDbPath, (db) => {
          if (!sqliteTableExists(db, 'conversation_summaries')) return;
          const cols = sqliteGetColumns(db, 'conversation_summaries');
          const pick = (name: string) => (cols.has(name) ? name : `NULL AS ${name}`);
          const rows = db
            .prepare(`
              SELECT
                ${pick('conversation_id')},
                ${pick('title')},
                ${pick('preview')},
                ${pick('step_count')},
                ${pick('last_modified_time')},
                ${pick('workspace_uris')},
                ${pick('status')},
                ${pick('source')},
                ${pick('project_id')},
                ${pick('parent_conversation_id')}
              FROM conversation_summaries
            `)
            .all() as Array<Record<string, unknown>>;
          for (const r of rows) {
            const cid = String(r.conversation_id ?? '').trim();
            if (cid) summaryMap.set(cid, r);
          }
        });
      } catch (err) {
        warnings.push({
          harness: this.id,
          path: summaryDbPath,
          code: 'SQLITE_ERROR',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Union summary IDs with orphan brain/<id> directories
    const allIds = new Set<string>(summaryMap.keys());
    const brainDir = path.join(rootDir, 'brain');
    if (fs.existsSync(brainDir)) {
      try {
        for (const d of fs.readdirSync(brainDir, { withFileTypes: true })) {
          if (d.isDirectory()) {
            const logsDir = path.join(brainDir, d.name, '.system_generated', 'logs');
            if (fs.existsSync(logsDir)) allIds.add(d.name);
          }
        }
      } catch {
        // ignore
      }
    }

    const bundles: ParsedSessionBundle[] = [];
    for (const convId of allIds) {
      const summary = summaryMap.get(convId);
      const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
      const parsed = fs.existsSync(logsDir)
        ? parseTranscriptJsonl(logsDir, warnings)
        : { messages: [] as NormalizedMessage[], inputTokens: 0, outputTokens: 0, hasTokens: false };

      const storage = computeConvStorageBytes(rootDir, convId);
      const messages = parsed.messages;
      const firstUser = messages.find((m) => m.role === 'user')?.content;

      const summaryTitle = summary && typeof summary.title === 'string' ? summary.title.trim() : '';
      const summaryPreview = summary && typeof summary.preview === 'string' ? summary.preview.trim() : '';
      const title = extractTitleFromText(
        summaryTitle || firstUser || summaryPreview || '',
        `AGY ${variant.toUpperCase()} ${convId.slice(0, 8)}`,
      );
      const preview = extractPreview(summaryPreview || firstUser || title);

      const wsRaw = summary && typeof summary.workspace_uris === 'string' ? summary.workspace_uris : undefined;
      const identity = normalizeProjectIdentity(wsRaw, env.platform);

      const modifiedAt =
        normalizeTimestampMs(summary?.last_modified_time) ??
        parsed.updatedAt ??
        (storage.maxMtimeMs > 0 ? Math.round(storage.maxMtimeMs) : Math.round(source.mtimeMs));
      const createdAt = parsed.createdAt ?? modifiedAt;

      const stats = countMessageStats(messages);
      const transcriptPath = path.join(logsDir, 'transcript.jsonl');

      bundles.push({
        session: {
          id: `antigravity:${variant}:${convId}`,
          harness: this.id,
          sourceKind: 'local_harness',
          variant,
          nativeId: convId,
          title,
          preview,
          projectKey: identity?.projectKey,
          projectPath: identity?.projectPath,
          projectName: identity?.projectName,
          model: parsed.model,
          createdAt,
          updatedAt: Math.max(modifiedAt, parsed.updatedAt ?? 0),
          ...stats,
          inputTokens: parsed.hasTokens ? parsed.inputTokens : undefined,
          outputTokens: parsed.hasTokens ? parsed.outputTokens : undefined,
          storageBytes: storage.bytes,
          sourcePath: fs.existsSync(transcriptPath) ? transcriptPath : summaryDbPath,
          metadata: summary
            ? {
                stepCount: summary.step_count,
                status: summary.status,
                parentConversationId: summary.parent_conversation_id || undefined,
              }
            : undefined,
        },
        messages,
      });
    }

    return bundles;
  }
}
