import fs from 'node:fs';
import path from 'node:path';
import type { PathEnv } from '../core/paths.js';
import { normalizeProjectIdentity } from '../core/paths.js';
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
  stringifyCompact,
  statSafe,
  type HarnessAdapter,
} from './base.js';

function parseDurationToDays(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw !== 'string') return undefined;
  const m = raw.trim().match(/^(\d+(?:\.\d+)?)\s*(h|hr|hrs|d|day|days|w|wk|wks|m|mo|mos)$/i);
  if (!m) return undefined;
  const val = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (unit.startsWith('h')) return Math.max(1, Math.ceil(val / 24));
  if (unit.startsWith('w')) return Math.round(val * 7);
  if (unit.startsWith('m')) return Math.round(val * 30);
  return Math.max(1, Math.round(val));
}

function readGeminiRetention(env: PathEnv): {
  enabled: boolean;
  days: number;
  maxCount?: number;
  fromSettings: boolean;
  configPath: string;
} {
  const configPath = path.join(env.homeDir, '.gemini', 'settings.json');
  if (fs.existsSync(configPath)) {
    try {
      const parsed = safeJsonParse<Record<string, unknown>>(fs.readFileSync(configPath, 'utf8'));
      const general = parsed?.general && typeof parsed.general === 'object'
        ? (parsed.general as Record<string, unknown>)
        : undefined;
      const ret = general?.sessionRetention && typeof general.sessionRetention === 'object'
        ? (general.sessionRetention as Record<string, unknown>)
        : undefined;
      if (ret) {
        const enabled = ret.enabled !== false;
        const parsedDays = parseDurationToDays(ret.maxAge);
        const maxCount =
          typeof ret.maxCount === 'number' && Number.isInteger(ret.maxCount) && ret.maxCount > 0
            ? ret.maxCount
            : undefined;
        return {
          enabled,
          days: parsedDays ?? 30,
          maxCount,
          fromSettings: true,
          configPath,
        };
      }
    } catch {
      // ignore invalid JSON and fall back to documented default
    }
  }
  return { enabled: true, days: 30, fromSettings: false, configPath };
}

function classifyGeminiCliPath(rel: string): DiskCategory {
  const norm = rel.replace(/\\/g, '/').toLowerCase();
  if (norm === 'tmp/bin' || norm.startsWith('tmp/bin/')) return 'runtime';
  if (norm.includes('/chats/') || norm.startsWith('history/')) return 'chats';
  if (norm.includes('/logs/') || norm.endsWith('.log')) return 'logs';
  if (norm.includes('/cache/')) return 'cache';
  return 'other';
}

function loadGeminiProjectsMap(geminiRoot: string): Map<string, string> {
  const map = new Map<string, string>();
  const fp = path.join(geminiRoot, 'projects.json');
  if (!fs.existsSync(fp)) return map;
  try {
    const parsed = safeJsonParse<Record<string, unknown>>(fs.readFileSync(fp, 'utf8'));
    const projects = parsed?.projects;
    if (projects && typeof projects === 'object' && !Array.isArray(projects)) {
      for (const [k, v] of Object.entries(projects as Record<string, unknown>)) {
        if (typeof v === 'string' && v.trim()) {
          map.set(k.toLowerCase(), v.trim());
          map.set(v.trim().toLowerCase(), k);
        }
      }
    }
  } catch {
    // ignore
  }
  return map;
}

function resolveGeminiProjectPath(
  slugDir: string,
  slug: string,
  projectsMap: Map<string, string>,
): string | undefined {
  const projectRootFile = path.join(slugDir, '.project_root');
  if (fs.existsSync(projectRootFile)) {
    try {
      const content = fs.readFileSync(projectRootFile, 'utf8').trim();
      if (content) return content;
    } catch {
      // ignore
    }
  }
  const fromMap = projectsMap.get(slug.toLowerCase());
  if (fromMap && (fromMap.includes('/') || fromMap.includes('\\') || /^[a-zA-Z]:/.test(fromMap))) {
    return fromMap;
  }
  return undefined;
}

function extractGeminiContent(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          if (typeof rec.text === 'string') return rec.text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n\n');
  }
  if (raw && typeof raw === 'object' && typeof (raw as Record<string, unknown>).text === 'string') {
    return String((raw as Record<string, unknown>).text);
  }
  return '';
}

function mapGeminiMessages(rawMessages: Array<Record<string, unknown>>): {
  messages: NormalizedMessage[];
  model?: string;
  inputTokens: number;
  outputTokens: number;
  hasTokens: boolean;
} {
  const messages: NormalizedMessage[] = [];
  let model: string | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let hasTokens = false;
  let seq = 0;

  for (const m of rawMessages) {
    const type = String(m.type ?? m.role ?? '').toLowerCase();
    const role: NormalizedMessage['role'] =
      type === 'user'
        ? 'user'
        : type === 'gemini' || type === 'model' || type === 'assistant'
          ? 'assistant'
          : type === 'tool'
            ? 'tool'
            : 'system';

    if (typeof m.model === 'string' && m.model) model = m.model;

    let tokens: number | undefined;
    if (m.tokens && typeof m.tokens === 'object') {
      const t = m.tokens as Record<string, unknown>;
      const inp = typeof t.input === 'number' ? t.input : 0;
      const out = typeof t.output === 'number' ? t.output : 0;
      if (inp > 0 || out > 0) {
        inputTokens += inp;
        outputTokens += out;
        hasTokens = true;
        tokens = inp + out;
      }
    }

    const content = cleanText(extractGeminiContent(m.content ?? m.parts ?? m.text));
    let thinking: string | undefined;
    if (Array.isArray(m.thoughts)) {
      const tStr = m.thoughts
        .map((th) => {
          if (typeof th === 'string') return th;
          if (th && typeof th === 'object') {
            const rec = th as Record<string, unknown>;
            return [rec.subject, rec.description].filter(Boolean).join(': ');
          }
          return '';
        })
        .filter(Boolean)
        .join('\n');
      thinking = cleanText(tStr) || undefined;
    }

    const toolCalls: ToolCallRecord[] = [];
    if (Array.isArray(m.toolCalls)) {
      for (const tcRaw of m.toolCalls) {
        if (!tcRaw || typeof tcRaw !== 'object') continue;
        const tc = tcRaw as Record<string, unknown>;
        toolCalls.push({
          id: typeof tc.id === 'string' ? tc.id : undefined,
          name: typeof tc.name === 'string' ? tc.name : 'tool',
          input: tc.args !== undefined ? stringifyCompact(tc.args) : undefined,
          output: tc.result !== undefined ? stringifyCompact(tc.result) : undefined,
          isError: tc.status === 'error' || Boolean(tc.isError),
        });
      }
    }

    if (!content && !thinking && toolCalls.length === 0) continue;

    messages.push({
      seq: seq++,
      role,
      content,
      thinking,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      model: typeof m.model === 'string' ? m.model : undefined,
      timestamp: normalizeTimestampMs(m.timestamp),
      tokens,
    });
  }

  return { messages, model, inputTokens, outputTokens, hasTokens };
}

export class GeminiCliAdapter implements HarnessAdapter {
  readonly id = 'gemini-cli' as const;
  readonly displayName = 'Gemini CLI';

  detect(env: PathEnv): HarnessDetection {
    const geminiRoot = path.join(env.homeDir, '.gemini');
    const candidates = ['tmp', 'history', 'logs', 'projects.json']
      .map((name) => path.join(geminiRoot, name))
      .filter((p) => fs.existsSync(p));
    return {
      id: this.id,
      displayName: this.displayName,
      detected: candidates.length > 0,
      roots: candidates,
    };
  }

  getRetentionPolicy(env: PathEnv): RetentionPolicy {
    const ret = readGeminiRetention(env);
    const snippet = '{\n  "general": {\n    "sessionRetention": {\n      "enabled": true,\n      "maxAge": "30d",\n      "maxCount": 50\n    }\n  }\n}';
    if (!ret.enabled) {
      return {
        mode: 'unlimited',
        source: 'settings',
        verifiedAt: '2026-12',
        configPath: ret.configPath,
        configSnippet: snippet,
        prunedItemsEn: 'Disabled via settings.json (sessionRetention.enabled = false)',
        prunedItemsJa: 'settings.json で自動削除オフ (sessionRetention.enabled = false)',
        keptItemsEn: 'All session JSONL/JSON files under ~/.gemini/tmp/*/chats',
        keptItemsJa: '~/.gemini/tmp/*/chats 配下の全セッション',
        summaryEn: 'Auto-prune disabled in ~/.gemini/settings.json.',
        summaryJa: '~/.gemini/settings.json で自動削除が無効化されています。',
      };
    }

    const maxCountNoteEn = ret.maxCount ? ` / max ${ret.maxCount} sessions` : '';
    const maxCountNoteJa = ret.maxCount ? ` / 上限 ${ret.maxCount}件` : '';
    return {
      mode: 'auto_prune',
      days: ret.days,
      maxCount: ret.maxCount,
      source: ret.fromSettings ? 'settings' : 'default',
      verifiedAt: '2026-12',
      configPath: ret.configPath,
      configSnippet: snippet,
      prunedItemsEn: 'Older session logs under ~/.gemini/tmp/*/chats',
      prunedItemsJa: '~/.gemini/tmp/*/chats 配下の古いセッションログ',
      keptItemsEn: 'projects.json, settings.json, recent sessions within limit',
      keptItemsJa: 'projects.json、settings.json、保持期間内のセッション',
      summaryEn: `Auto-prunes sessions older than ${ret.days}d${maxCountNoteEn} (sessionRetention${ret.fromSettings ? ' from settings.json' : ' default'}).`,
      summaryJa: `${ret.days}日超${maxCountNoteJa}のセッションを自動削除 (sessionRetention${ret.fromSettings ? ' / settings.json' : ' / 既定値'})`,
    };
  }

  getDiskRules(env: PathEnv): HarnessDiskSpec {
    const geminiRoot = path.join(env.homeDir, '.gemini');
    // Explicitly scope to Gemini CLI dirs so Antigravity (~/.gemini/antigravity*) is NEVER double-counted
    return {
      harness: this.id,
      displayName: this.displayName,
      rules: [
        {
          rootPath: path.join(geminiRoot, 'tmp'),
          label: '~/.gemini/tmp',
          classify: (rel) => classifyGeminiCliPath(`tmp/${rel}`),
        },
        {
          rootPath: path.join(geminiRoot, 'history'),
          label: '~/.gemini/history',
          classify: () => 'chats',
        },
        {
          rootPath: path.join(geminiRoot, 'logs'),
          label: '~/.gemini/logs',
          classify: () => 'logs',
        },
        {
          rootPath: path.join(geminiRoot, 'projects.json'),
          label: '~/.gemini/projects.json',
          classify: () => 'other',
        },
      ],
    };
  }

  async scanSources(env: PathEnv, warnings: AdapterWarning[]): Promise<SourceDescriptor[]> {
    const tmpDir = path.join(env.homeDir, '.gemini', 'tmp');
    if (!fs.existsSync(tmpDir)) return [];

    const sources: SourceDescriptor[] = [];
    let projectDirs: fs.Dirent[];
    try {
      projectDirs = fs.readdirSync(tmpDir, { withFileTypes: true });
    } catch (err) {
      warnings.push({
        harness: this.id,
        path: tmpDir,
        code: 'READDIR_ERROR',
        message: err instanceof Error ? err.message : String(err),
      });
      return [];
    }

    for (const d of projectDirs) {
      if (!d.isDirectory() || d.name.toLowerCase() === 'bin') continue;
      const slugDir = path.join(tmpDir, d.name);
      const chatsDir = path.join(slugDir, 'chats');
      if (!fs.existsSync(chatsDir)) continue;

      let files: fs.Dirent[];
      try {
        files = fs.readdirSync(chatsDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const f of files) {
        if (!f.isFile()) continue;
        if (!f.name.endsWith('.jsonl') && !f.name.endsWith('.json')) continue;
        const full = path.join(chatsDir, f.name);
        const st = statSafe(full);
        if (!st) continue;
        sources.push({
          sourceKey: `gemini-cli:${d.name}:${f.name}`,
          harness: this.id,
          kind: 'file',
          path: full,
          mtimeMs: st.mtimeMs,
          sizeBytes: st.size,
          extra: { slug: d.name, slugDir },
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
    const geminiRoot = path.join(env.homeDir, '.gemini');
    const projectsMap = loadGeminiProjectsMap(geminiRoot);
    const slug = String(source.extra?.slug ?? '');
    const slugDir = String(source.extra?.slugDir ?? path.dirname(path.dirname(source.path)));

    const raw = fs.readFileSync(source.path, 'utf8');
    let sessionId = path.basename(source.path).replace(/\.(jsonl|json)$/i, '');
    let startTime: number | undefined;
    let lastUpdated: number | undefined;
    let rawMessages: Array<Record<string, unknown>> = [];

    if (source.path.endsWith('.jsonl')) {
      const lines = raw.split(/\r?\n/);
      const messageById = new Map<string, Record<string, unknown>>();
      const orderedIds: string[] = [];
      let fallbackIdx = 0;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        const obj = safeJsonParse<Record<string, unknown>>(line);
        if (!obj) {
          warnings.push({
            harness: this.id,
            path: source.path,
            code: 'MALFORMED_LINE',
            message: `Skipped invalid JSON on line ${i + 1}`,
          });
          continue;
        }

        if (typeof obj.sessionId === 'string' && obj.sessionId) {
          sessionId = obj.sessionId;
        }
        const stTs = normalizeTimestampMs(obj.startTime);
        if (stTs && (!startTime || stTs < startTime)) startTime = stTs;
        const luTs = normalizeTimestampMs(obj.lastUpdated);
        if (luTs && (!lastUpdated || luTs > lastUpdated)) lastUpdated = luTs;

        // 2026 JSONL patch format: {"$set": {"messages": [...], "lastUpdated": ...}}
        if (obj.$set && typeof obj.$set === 'object') {
          const patch = obj.$set as Record<string, unknown>;
          const pLu = normalizeTimestampMs(patch.lastUpdated);
          if (pLu && (!lastUpdated || pLu > lastUpdated)) lastUpdated = pLu;
          if (Array.isArray(patch.messages)) {
            for (const mRaw of patch.messages) {
              if (!mRaw || typeof mRaw !== 'object') continue;
              const m = mRaw as Record<string, unknown>;
              const key = typeof m.id === 'string' && m.id ? m.id : `idx-${fallbackIdx++}`;
              if (!messageById.has(key)) orderedIds.push(key);
              messageById.set(key, m);
            }
          }
          continue;
        }

        // Direct message line variant
        if (Array.isArray(obj.messages)) {
          for (const mRaw of obj.messages) {
            if (!mRaw || typeof mRaw !== 'object') continue;
            const m = mRaw as Record<string, unknown>;
            const key = typeof m.id === 'string' && m.id ? m.id : `idx-${fallbackIdx++}`;
            if (!messageById.has(key)) orderedIds.push(key);
            messageById.set(key, m);
          }
        } else if (obj.type && (obj.content !== undefined || obj.parts !== undefined || obj.text !== undefined)) {
          const key = typeof obj.id === 'string' && obj.id ? obj.id : `idx-${fallbackIdx++}`;
          if (!messageById.has(key)) orderedIds.push(key);
          messageById.set(key, obj);
        }
      }

      rawMessages = orderedIds.map((id) => messageById.get(id)!);
    } else {
      // Legacy single JSON file
      const obj = safeJsonParse<Record<string, unknown>>(raw);
      if (!obj) return [];
      if (typeof obj.sessionId === 'string' && obj.sessionId) sessionId = obj.sessionId;
      startTime = normalizeTimestampMs(obj.startTime);
      lastUpdated = normalizeTimestampMs(obj.lastUpdated);
      if (Array.isArray(obj.messages)) {
        rawMessages = obj.messages.filter(
          (m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'),
        );
      }
    }

    const mapped = mapGeminiMessages(rawMessages);
    if (mapped.messages.length === 0) return [];

    const projRaw = resolveGeminiProjectPath(slugDir, slug, projectsMap);
    const identity =
      normalizeProjectIdentity(projRaw, env.platform) ??
      (slug ? { projectKey: `slug:gemini:${slug.toLowerCase()}`, projectPath: slug, projectName: slug } : undefined);

    const firstUser = mapped.messages.find((m) => m.role === 'user')?.content ?? mapped.messages[0].content;
    const title = extractTitleFromText(firstUser, `Gemini CLI ${sessionId.slice(0, 8)}`);
    const preview = extractPreview(firstUser || title);
    const stats = countMessageStats(mapped.messages);
    const fallbackTime = Math.round(source.mtimeMs);
    const uniqueNativeId = `${slug ? slug + ':' : ''}${path.basename(source.path).replace(/\.(jsonl|json)$/i, '')}`;
    const finalUpdatedAt =
      lastUpdated ??
      mapped.messages[mapped.messages.length - 1].timestamp ??
      startTime ??
      fallbackTime;
    const ret = readGeminiRetention(env);
    const expiresAt = ret.enabled ? finalUpdatedAt + ret.days * 86_400_000 : undefined;

    return [
      {
        session: {
          id: `gemini-cli:${uniqueNativeId}`,
          harness: this.id,
          sourceKind: 'local_harness',
          nativeId: sessionId,
          title,
          preview,
          projectKey: identity?.projectKey,
          projectPath: identity?.projectPath,
          projectName: identity?.projectName,
          model: mapped.model,
          createdAt: startTime ?? mapped.messages[0].timestamp ?? fallbackTime,
          updatedAt: finalUpdatedAt,
          ...stats,
          inputTokens: mapped.hasTokens ? mapped.inputTokens : undefined,
          outputTokens: mapped.hasTokens ? mapped.outputTokens : undefined,
          storageBytes: source.sizeBytes,
          sourcePath: source.path,
          expiresAt,
        },
        messages: mapped.messages,
      },
    ];
  }
}
