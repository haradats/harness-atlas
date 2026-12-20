import fs from 'node:fs';
import path from 'node:path';
import type { PathEnv } from '../core/paths.js';
import { normalizeProjectIdentity, projectIdentityFromSlug } from '../core/paths.js';
import { sqliteTableExists, withReadOnlySqlite } from '../core/sqlite-reader.js';
import type {
  AdapterWarning,
  DiskCategory,
  HarnessDetection,
  HarnessDiskSpec,
  NormalizedMessage,
  ParsedSessionBundle,
  RetentionPolicy,
  SourceDescriptor,
} from '../core/types.js';
import {
  cleanText,
  countMessageStats,
  extractPreview,
  extractTitleFromText,
  normalizeTimestampMs,
  safeJsonParse,
  statSafe,
  type HarnessAdapter,
} from './base.js';

function getCursorUserDir(env: PathEnv): string {
  return path.join(env.appDataDir, 'Cursor', 'User');
}

function classifyCursorUserPath(rel: string): DiskCategory {
  const norm = rel.replace(/\\/g, '/').toLowerCase();
  const top = norm.split('/')[0];
  if (top === 'globalstorage' || top === 'workspacestorage') {
    if (norm.endsWith('.vscdb') || norm.endsWith('.vscdb.backup') || norm.includes('state.vscdb')) {
      return 'databases';
    }
    return 'chats';
  }
  if (top === 'history') return 'snapshots';
  return 'other';
}

function classifyCursorHomePath(rel: string): DiskCategory {
  const norm = rel.replace(/\\/g, '/').toLowerCase();
  const top = norm.split('/')[0];
  if (top === 'projects') return 'chats';
  if (top === 'ai-tracking') return 'databases';
  if (top === 'extensions' || top === 'plugins' || top === 'skills-cursor') return 'runtime';
  if (norm.includes('cache')) return 'cache';
  return 'other';
}

function loadWorkspaceFolderMap(cursorUserDir: string): Map<string, string> {
  const map = new Map<string, string>();
  const wsRoot = path.join(cursorUserDir, 'workspaceStorage');
  if (!fs.existsSync(wsRoot)) return map;
  let dirs: fs.Dirent[];
  try {
    dirs = fs.readdirSync(wsRoot, { withFileTypes: true });
  } catch {
    return map;
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const wsJson = path.join(wsRoot, d.name, 'workspace.json');
    if (!fs.existsSync(wsJson)) continue;
    try {
      const obj = safeJsonParse<Record<string, unknown>>(fs.readFileSync(wsJson, 'utf8'));
      const folder = typeof obj?.folder === 'string' ? obj.folder : typeof obj?.workspace === 'string' ? obj.workspace : undefined;
      if (folder) map.set(d.name, folder);
    } catch {
      // ignore
    }
  }
  return map;
}

function toUtf8String(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  return '';
}

function extractBubbleText(bubble: Record<string, unknown>): string {
  if (typeof bubble.text === 'string' && bubble.text.trim()) {
    return cleanText(bubble.text);
  }
  if (typeof bubble.rawText === 'string' && bubble.rawText.trim()) {
    return cleanText(bubble.rawText);
  }
  if (typeof bubble.richText === 'string' && bubble.richText.trim()) {
    const rt = safeJsonParse<Record<string, unknown>>(bubble.richText);
    if (rt && typeof rt === 'object') {
      const collect = (node: unknown): string[] => {
        if (!node || typeof node !== 'object') return [];
        const rec = node as Record<string, unknown>;
        const out: string[] = [];
        if (typeof rec.text === 'string') out.push(rec.text);
        if (Array.isArray(rec.children)) {
          for (const child of rec.children) out.push(...collect(child));
        }
        return out;
      };
      const collected = collect(rt.root ?? rt).join(' ').trim();
      if (collected) return cleanText(collected);
    }
  }
  return '';
}

export class CursorAdapter implements HarnessAdapter {
  readonly id = 'cursor' as const;
  readonly displayName = 'Cursor';

  detect(env: PathEnv): HarnessDetection {
    const roots = [getCursorUserDir(env), path.join(env.homeDir, '.cursor')].filter((p) =>
      fs.existsSync(p),
    );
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
      prunedItemsEn: 'None automatically for state.vscdb; History snapshots & caches accumulate',
      prunedItemsJa: 'state.vscdb の自動削除なし（History やキャッシュが蓄積）',
      keptItemsEn: 'globalStorage/state.vscdb, workspaceStorage, agent-transcripts',
      keptItemsJa: 'globalStorage/state.vscdb、workspaceStorage、agent-transcripts',
      summaryEn: 'Retained locally in state.vscdb & workspaceStorage; History snapshots accumulate over time.',
      summaryJa: 'state.vscdb と workspaceStorage に無期限保持。History スナップショットが蓄積します。',
    };
  }

  getDiskRules(env: PathEnv): HarnessDiskSpec {
    return {
      harness: this.id,
      displayName: this.displayName,
      rules: [
        {
          rootPath: getCursorUserDir(env),
          label: 'Cursor/User',
          classify: (rel) => classifyCursorUserPath(rel),
        },
        {
          rootPath: path.join(env.homeDir, '.cursor'),
          label: '~/.cursor',
          classify: (rel) => classifyCursorHomePath(rel),
        },
      ],
    };
  }

  async scanSources(env: PathEnv): Promise<SourceDescriptor[]> {
    const sources: SourceDescriptor[] = [];

    const cursorUserDir = getCursorUserDir(env);
    const gsDb = path.join(cursorUserDir, 'globalStorage', 'state.vscdb');
    const gsSt = statSafe(gsDb);
    if (gsSt) {
      sources.push({
        sourceKey: 'cursor:global-state-vscdb',
        harness: this.id,
        kind: 'sqlite_db',
        path: gsDb,
        mtimeMs: gsSt.mtimeMs,
        sizeBytes: gsSt.size,
        variant: 'ide',
        extra: { cursorUserDir },
      });
    }

    const projectsDir = path.join(env.homeDir, '.cursor', 'projects');
    if (fs.existsSync(projectsDir)) {
      let projDirs: fs.Dirent[];
      try {
        projDirs = fs.readdirSync(projectsDir, { withFileTypes: true });
      } catch {
        projDirs = [];
      }
      for (const d of projDirs) {
        if (!d.isDirectory()) continue;
        const atDir = path.join(projectsDir, d.name, 'agent-transcripts');
        if (!fs.existsSync(atDir)) continue;
        const walkTranscripts = (dir: string): void => {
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
              walkTranscripts(full);
            } else if (e.isFile() && /\.(jsonl|json|txt)$/i.test(e.name)) {
              const st = statSafe(full);
              if (!st) continue;
              const baseId = path.basename(e.name).replace(/\.(jsonl|json|txt)$/i, '');
              sources.push({
                sourceKey: `cursor:transcript:${d.name}:${baseId}`,
                harness: this.id,
                kind: 'file',
                path: full,
                mtimeMs: st.mtimeMs,
                sizeBytes: st.size,
                variant: 'agent-transcript',
                extra: { slug: d.name, nativeId: baseId },
              });
            }
          }
        };
        walkTranscripts(atDir);
      }
    }

    return sources;
  }

  async parseSource(
    source: SourceDescriptor,
    env: PathEnv,
    warnings: AdapterWarning[],
  ): Promise<ParsedSessionBundle[]> {
    if (source.kind === 'sqlite_db') {
      const cursorUserDir = String(source.extra?.cursorUserDir ?? getCursorUserDir(env));
      const wsMap = loadWorkspaceFolderMap(cursorUserDir);

      return withReadOnlySqlite(source.path, (db) => {
        const hasDiskKv = sqliteTableExists(db, 'cursorDiskKV');
        const hasHeaders = sqliteTableExists(db, 'composerHeaders');
        if (!hasDiskKv && !hasHeaders) return [];

        const composerHeaders = new Map<string, { workspaceId?: string; createdAt?: number; lastUpdatedAt?: number; isArchived?: boolean }>();
        if (hasHeaders) {
          const hRows = db
            .prepare('SELECT composerId, workspaceId, createdAt, lastUpdatedAt, isArchived FROM composerHeaders')
            .all() as Array<Record<string, unknown>>;
          for (const h of hRows) {
            const cid = String(h.composerId ?? '').trim();
            if (!cid) continue;
            composerHeaders.set(cid, {
              workspaceId: typeof h.workspaceId === 'string' ? h.workspaceId : undefined,
              createdAt: normalizeTimestampMs(h.createdAt),
              lastUpdatedAt: normalizeTimestampMs(h.lastUpdatedAt),
              isArchived: Number(h.isArchived ?? 0) === 1,
            });
          }
        }

        const bubblesByComposer = new Map<string, Map<string, Record<string, unknown>>>();
        const composers = new Map<string, Record<string, unknown>>();
        const composerByteEstimate = new Map<string, number>();

        if (hasDiskKv) {
          const cRows = db
            .prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%'")
            .all() as Array<{ key: string; value: unknown }>;
          for (const row of cRows) {
            const cid = row.key.slice('composerData:'.length);
            const str = toUtf8String(row.value);
            composerByteEstimate.set(cid, (composerByteEstimate.get(cid) ?? 0) + Buffer.byteLength(str, 'utf8'));
            const parsed = safeJsonParse<Record<string, unknown>>(str);
            if (parsed) composers.set(cid, parsed);
          }

          const bRows = db
            .prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'bubbleId:%'")
            .all() as Array<{ key: string; value: unknown }>;
          for (const row of bRows) {
            const rest = row.key.slice('bubbleId:'.length);
            const sep = rest.indexOf(':');
            if (sep === -1) continue;
            const cid = rest.slice(0, sep);
            const bid = rest.slice(sep + 1);
            const str = toUtf8String(row.value);
            composerByteEstimate.set(cid, (composerByteEstimate.get(cid) ?? 0) + Buffer.byteLength(str, 'utf8'));
            const parsed = safeJsonParse<Record<string, unknown>>(str);
            if (!parsed) continue;
            let map = bubblesByComposer.get(cid);
            if (!map) {
              map = new Map();
              bubblesByComposer.set(cid, map);
            }
            map.set(bid, parsed);
          }
        }

        const allComposerIds = new Set<string>([...composers.keys(), ...bubblesByComposer.keys()]);
        const bundles: ParsedSessionBundle[] = [];

        for (const cid of allComposerIds) {
          const data = composers.get(cid);
          const hdr = composerHeaders.get(cid);
          const bMap = bubblesByComposer.get(cid);
          const messages: NormalizedMessage[] = [];
          let seq = 0;

          if (data && Array.isArray(data.fullConversationHeadersOnly) && bMap) {
            for (const hItem of data.fullConversationHeadersOnly) {
              if (!hItem || typeof hItem !== 'object') continue;
              const bid = String((hItem as Record<string, unknown>).bubbleId ?? '');
              const bubble = bMap.get(bid);
              if (!bubble) continue;
              const text = extractBubbleText(bubble);
              if (!text) continue;
              const role: NormalizedMessage['role'] = Number(bubble.type) === 1 ? 'user' : 'assistant';
              messages.push({
                seq: seq++,
                role,
                content: text,
                timestamp: normalizeTimestampMs(bubble.createdAt),
              });
            }
          }

          // Fallback: if headersOnly was empty but bubbles exist, read bubbles directly
          if (messages.length === 0 && bMap && bMap.size > 0) {
            for (const bubble of bMap.values()) {
              const text = extractBubbleText(bubble);
              if (!text) continue;
              const role: NormalizedMessage['role'] = Number(bubble.type) === 1 ? 'user' : 'assistant';
              messages.push({
                seq: seq++,
                role,
                content: text,
                timestamp: normalizeTimestampMs(bubble.createdAt),
              });
            }
          }

          // Legacy embedded conversation array fallback
          if (messages.length === 0 && data && Array.isArray(data.conversation)) {
            for (const item of data.conversation) {
              if (!item || typeof item !== 'object') continue;
              const rec = item as Record<string, unknown>;
              const text = extractBubbleText(rec);
              if (!text) continue;
              const role: NormalizedMessage['role'] = Number(rec.type) === 1 ? 'user' : 'assistant';
              messages.push({
                seq: seq++,
                role,
                content: text,
                timestamp: normalizeTimestampMs(rec.createdAt),
              });
            }
          }

          const titleCandidate =
            (data && typeof data.name === 'string' && data.name.trim()) ||
            (data && typeof data.text === 'string' && data.text.trim()) ||
            messages.find((m) => m.role === 'user')?.content ||
            '';

          // Skip completely empty Cursor composer shells
          if (messages.length === 0 && !titleCandidate) continue;

          const folderUri = hdr?.workspaceId ? wsMap.get(hdr.workspaceId) : undefined;
          const identity = normalizeProjectIdentity(folderUri, env.platform);

          const createdAt =
            hdr?.createdAt ??
            normalizeTimestampMs(data?.createdAt) ??
            messages[0]?.timestamp ??
            Math.round(source.mtimeMs);
          const updatedAt =
            hdr?.lastUpdatedAt ??
            normalizeTimestampMs(data?.lastUpdatedAt) ??
            messages[messages.length - 1]?.timestamp ??
            createdAt;

          const stats = countMessageStats(messages);
          const title = extractTitleFromText(titleCandidate, `Cursor Composer ${cid.slice(0, 8)}`);
          const preview = extractPreview(messages.find((m) => m.role === 'user')?.content ?? titleCandidate);

          bundles.push({
            session: {
              id: `cursor:${cid}`,
              harness: this.id,
              sourceKind: 'local_harness',
              variant: 'ide',
              nativeId: cid,
              title,
              preview,
              projectKey: identity?.projectKey,
              projectPath: identity?.projectPath,
              projectName: identity?.projectName,
              createdAt,
              updatedAt,
              ...stats,
              storageBytes: composerByteEstimate.get(cid) ?? 0,
              sourcePath: source.path,
              archived: hdr?.isArchived,
            },
            messages,
          });
        }

        return bundles;
      });
    }

    // ~/.cursor/projects/<slug>/agent-transcripts/*
    const slug = String(source.extra?.slug ?? '');
    const nativeId = String(source.extra?.nativeId ?? path.basename(source.path));
    const raw = fs.readFileSync(source.path, 'utf8');
    const messages: NormalizedMessage[] = [];
    let seq = 0;

    if (source.path.toLowerCase().endsWith('.jsonl')) {
      const lines = raw.split(/\r?\n/);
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
        const roleRaw = String(obj.role ?? obj.type ?? 'assistant').toLowerCase();
        const role: NormalizedMessage['role'] =
          roleRaw === 'user' ? 'user' : roleRaw === 'system' ? 'system' : 'assistant';
        let content = '';
        const msgObj = (obj.message && typeof obj.message === 'object')
          ? (obj.message as Record<string, unknown>)
          : obj;
        if (typeof msgObj.content === 'string') {
          content = msgObj.content;
        } else if (Array.isArray(msgObj.content)) {
          content = msgObj.content
            .map((p) => (p && typeof p === 'object' ? String((p as Record<string, unknown>).text ?? '') : typeof p === 'string' ? p : ''))
            .filter(Boolean)
            .join('\n');
        } else if (typeof obj.text === 'string') {
          content = obj.text;
        }
        content = cleanText(content);
        if (!content) continue;
        messages.push({ seq: seq++, role, content, timestamp: normalizeTimestampMs(obj.timestamp) });
      }
    } else if (raw.trim()) {
      messages.push({ seq: 0, role: 'assistant', content: cleanText(raw) });
    }

    if (messages.length === 0) return [];
    const identity = projectIdentityFromSlug(slug, env.platform);
    const firstUser = messages.find((m) => m.role === 'user')?.content ?? messages[0].content;
    const stats = countMessageStats(messages);
    const ts = Math.round(source.mtimeMs);

    return [
      {
        session: {
          id: `cursor:transcript:${nativeId}`,
          harness: this.id,
          sourceKind: 'local_harness',
          variant: 'agent-transcript',
          nativeId,
          title: extractTitleFromText(firstUser, `Cursor Agent ${nativeId.slice(0, 8)}`),
          preview: extractPreview(firstUser),
          projectKey: identity?.projectKey,
          projectPath: identity?.projectPath,
          projectName: identity?.projectName,
          createdAt: messages[0]?.timestamp ?? ts,
          updatedAt: messages[messages.length - 1]?.timestamp ?? ts,
          ...stats,
          storageBytes: source.sizeBytes,
          sourcePath: source.path,
        },
        messages,
      },
    ];
  }
}
