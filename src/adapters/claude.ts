import fs from 'node:fs';
import path from 'node:path';
import type { PathEnv } from '../core/paths.js';
import { normalizeProjectIdentity, projectIdentityFromSlug } from '../core/paths.js';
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

function classifyClaudePath(rel: string): DiskCategory {
  const norm = rel.replace(/\\/g, '/').toLowerCase();
  const top = norm.split('/')[0];
  if (top === 'projects' || top === 'history.jsonl' || top === 'sessions') return 'chats';
  if (top === 'file-history' || top === 'shell-snapshots' || top === 'backups') return 'snapshots';
  if (top === 'image-cache' || top === 'paste-cache' || top === 'cache' || top === 'downloads') return 'cache';
  if (top === 'debug' || top === 'telemetry' || top === 'daemon.log') return 'logs';
  if (top === 'plugins' || top === 'hooks' || top === 'ide' || top === 'chrome') return 'runtime';
  return 'other';
}

function readClaudeRetentionDays(env: PathEnv): { days: number; fromSettings: boolean; configPath: string } {
  const configPath = path.join(env.homeDir, '.claude', 'settings.json');
  if (fs.existsSync(configPath)) {
    try {
      const parsed = safeJsonParse<Record<string, unknown>>(fs.readFileSync(configPath, 'utf8'));
      const val = parsed?.cleanupPeriodDays;
      if (typeof val === 'number' && Number.isInteger(val) && val >= 1) {
        return { days: val, fromSettings: true, configPath };
      }
    } catch {
      // fallback to documented default
    }
  }
  return { days: 30, fromSettings: false, configPath };
}

export class ClaudeAdapter implements HarnessAdapter {
  readonly id = 'claude' as const;
  readonly displayName = 'Claude Code';

  detect(env: PathEnv): HarnessDetection {
    const root = path.join(env.homeDir, '.claude');
    const exists = fs.existsSync(root);
    return {
      id: this.id,
      displayName: this.displayName,
      detected: exists,
      roots: exists ? [root] : [],
    };
  }

  getRetentionPolicy(env: PathEnv): RetentionPolicy {
    const { days, fromSettings, configPath } = readClaudeRetentionDays(env);
    return {
      mode: 'auto_prune',
      days,
      source: fromSettings ? 'settings' : 'default',
      verifiedAt: '2026-12',
      configPath,
      configSnippet: '{\n  "cleanupPeriodDays": 3650\n}',
      prunedItemsEn: 'Session JSONLs, shell-snapshots, backups, task logs',
      prunedItemsJa: 'セッション JSONL、shell-snapshots、backups、タスクログ',
      keptItemsEn: 'history.jsonl, memories, settings.json',
      keptItemsJa: 'history.jsonl、メモリ、設定ファイル',
      summaryEn: `Auto-deletes inactive sessions after ${days}d (cleanupPeriodDays${fromSettings ? ' from settings.json' : ' default'}).`,
      summaryJa: `非アクティブから ${days}日 で自動削除 (cleanupPeriodDays${fromSettings ? ' / settings.json' : ' / 既定値'})`,
    };
  }

  getDiskRules(env: PathEnv): HarnessDiskSpec {
    return {
      harness: this.id,
      displayName: this.displayName,
      rules: [
        {
          rootPath: path.join(env.homeDir, '.claude'),
          label: '~/.claude',
          classify: (rel) => classifyClaudePath(rel),
        },
      ],
    };
  }

  async scanSources(env: PathEnv, warnings: AdapterWarning[]): Promise<SourceDescriptor[]> {
    const projectsDir = path.join(env.homeDir, '.claude', 'projects');
    if (!fs.existsSync(projectsDir)) return [];

    const sources: SourceDescriptor[] = [];
    let projectDirs: fs.Dirent[];
    try {
      projectDirs = fs.readdirSync(projectsDir, { withFileTypes: true });
    } catch (err) {
      warnings.push({
        harness: this.id,
        path: projectsDir,
        code: 'READDIR_ERROR',
        message: err instanceof Error ? err.message : String(err),
      });
      return [];
    }

    const walkJsonl = (dir: string, slug: string, isSubagent: boolean): void => {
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
          walkJsonl(full, slug, isSubagent || e.name.toLowerCase() === 'subagents');
        } else if (e.isFile() && e.name.endsWith('.jsonl')) {
          const st = statSafe(full);
          if (!st) continue;
          const nativeId = path.basename(e.name, '.jsonl');
          sources.push({
            sourceKey: `claude:${slug}:${isSubagent ? 'sub:' : ''}${nativeId}`,
            harness: this.id,
            kind: 'file',
            path: full,
            mtimeMs: st.mtimeMs,
            sizeBytes: st.size,
            variant: isSubagent ? 'subagent' : undefined,
            extra: { slug, nativeId },
          });
        }
      }
    };

    for (const d of projectDirs) {
      if (d.isDirectory()) {
        walkJsonl(path.join(projectsDir, d.name), d.name, false);
      }
    }

    return sources;
  }

  async parseSource(
    source: SourceDescriptor,
    env: PathEnv,
    warnings: AdapterWarning[],
  ): Promise<ParsedSessionBundle[]> {
    const raw = fs.readFileSync(source.path, 'utf8');
    const lines = raw.split(/\r?\n/);

    const slug = String(source.extra?.slug ?? '');
    const fileNativeId = String(source.extra?.nativeId ?? path.basename(source.path, '.jsonl'));

    let sessionId = fileNativeId;
    let aiTitle: string | undefined;
    let cwd: string | undefined;
    let gitBranch: string | undefined;
    let model: string | undefined;
    let createdAt: number | undefined;
    let updatedAt: number | undefined;
    let inputTokens = 0;
    let outputTokens = 0;
    let hasUsage = false;

    const messages: NormalizedMessage[] = [];
    const pendingToolCalls = new Map<string, ToolCallRecord>();
    let seq = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const obj = safeJsonParse<Record<string, unknown>>(line);
      if (!obj || typeof obj !== 'object') {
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
      if (typeof obj.cwd === 'string' && obj.cwd && !cwd) {
        cwd = obj.cwd;
      }
      if (typeof obj.gitBranch === 'string' && obj.gitBranch && !gitBranch) {
        gitBranch = obj.gitBranch;
      }

      const ts = normalizeTimestampMs(obj.timestamp);
      if (ts) {
        if (!createdAt || ts < createdAt) createdAt = ts;
        if (!updatedAt || ts > updatedAt) updatedAt = ts;
      }

      const type = String(obj.type ?? '');

      if (type === 'ai-title' && typeof obj.aiTitle === 'string' && obj.aiTitle.trim()) {
        aiTitle = obj.aiTitle.trim();
        continue;
      }

      if (type === 'user' || type === 'assistant') {
        const msgObj = (obj.message && typeof obj.message === 'object')
          ? (obj.message as Record<string, unknown>)
          : undefined;
        if (!msgObj) continue;

        if (typeof msgObj.model === 'string' && msgObj.model) {
          model = msgObj.model;
        }
        if (msgObj.usage && typeof msgObj.usage === 'object') {
          const u = msgObj.usage as Record<string, unknown>;
          if (typeof u.input_tokens === 'number') {
            inputTokens += u.input_tokens;
            hasUsage = true;
          }
          if (typeof u.output_tokens === 'number') {
            outputTokens += u.output_tokens;
            hasUsage = true;
          }
        }

        const contentRaw = msgObj.content;
        const textParts: string[] = [];
        const thinkingParts: string[] = [];
        const toolCalls: ToolCallRecord[] = [];
        const orphanToolResults: string[] = [];

        if (typeof contentRaw === 'string') {
          textParts.push(contentRaw);
        } else if (Array.isArray(contentRaw)) {
          for (const block of contentRaw) {
            if (typeof block === 'string') {
              textParts.push(block);
              continue;
            }
            if (!block || typeof block !== 'object') continue;
            const b = block as Record<string, unknown>;
            const bType = String(b.type ?? '');

            if (bType === 'text' && typeof b.text === 'string') {
              textParts.push(b.text);
            } else if (bType === 'thinking' && typeof b.thinking === 'string') {
              thinkingParts.push(b.thinking);
            } else if (bType === 'tool_use') {
              const tc: ToolCallRecord = {
                id: typeof b.id === 'string' ? b.id : undefined,
                name: typeof b.name === 'string' ? b.name : 'tool',
                input: b.input !== undefined ? stringifyCompact(b.input) : undefined,
              };
              toolCalls.push(tc);
              if (tc.id) pendingToolCalls.set(tc.id, tc);
            } else if (bType === 'tool_result') {
              const resultId = typeof b.tool_use_id === 'string' ? b.tool_use_id : undefined;
              let resultText = '';
              if (typeof b.content === 'string') {
                resultText = b.content;
              } else if (Array.isArray(b.content)) {
                resultText = b.content
                  .map((item) => {
                    if (typeof item === 'string') return item;
                    if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).text === 'string') {
                      return String((item as Record<string, unknown>).text);
                    }
                    return stringifyCompact(item, 2000);
                  })
                  .join('\n');
              } else if (b.content !== undefined) {
                resultText = stringifyCompact(b.content, 4000);
              }
              const isErr = Boolean(b.is_error);
              const existing = resultId ? pendingToolCalls.get(resultId) : undefined;
              if (existing) {
                existing.output = stringifyCompact(resultText, 8000);
                if (isErr) existing.isError = true;
              } else if (resultText.trim()) {
                orphanToolResults.push(stringifyCompact(resultText, 4000));
              }
            }
          }
        }

        const text = cleanText(textParts.join('\n\n'));
        const thinking = cleanText(thinkingParts.join('\n\n')) || undefined;

        // Skip meta-only user tool_result carrier rows if everything paired cleanly
        if (!text && !thinking && toolCalls.length === 0 && orphanToolResults.length === 0) {
          continue;
        }

        const role: NormalizedMessage['role'] =
          type === 'assistant'
            ? 'assistant'
            : orphanToolResults.length > 0 && !text
              ? 'tool'
              : 'user';

        const finalContent = text || orphanToolResults.join('\n\n');
        const msgTokens =
          msgObj.usage && typeof msgObj.usage === 'object'
            ? (Number((msgObj.usage as Record<string, unknown>).input_tokens ?? 0) +
                Number((msgObj.usage as Record<string, unknown>).output_tokens ?? 0)) ||
              undefined
            : undefined;

        messages.push({
          seq: seq++,
          role,
          content: finalContent,
          thinking,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
          model: type === 'assistant' ? (typeof msgObj.model === 'string' ? msgObj.model : undefined) : undefined,
          timestamp: ts,
          tokens: msgTokens,
        });
      } else if (type === 'system' && typeof obj.content === 'string' && obj.content.trim()) {
        messages.push({
          seq: seq++,
          role: 'system',
          content: cleanText(obj.content),
          timestamp: ts,
        });
      }
    }

    if (messages.length === 0 && !aiTitle) {
      return [];
    }

    const identity =
      normalizeProjectIdentity(cwd, env.platform) ??
      projectIdentityFromSlug(slug, env.platform);

    const firstUser = messages.find((m) => m.role === 'user' && m.content.trim());
    const title = aiTitle
      ? aiTitle
      : extractTitleFromText(firstUser?.content ?? messages[0]?.content ?? '', `Claude Session ${fileNativeId.slice(0, 8)}`);
    const preview = extractPreview(firstUser?.content ?? messages[0]?.content ?? title);
    const stats = countMessageStats(messages);

    const fallbackTime = Math.round(source.mtimeMs);
    const fullId = source.variant ? `claude:${source.variant}:${fileNativeId}` : `claude:${sessionId}`;
    const finalUpdatedAt = updatedAt ?? fallbackTime;
    const { days: retentionDays } = readClaudeRetentionDays(env);
    const expiresAt = source.variant ? undefined : finalUpdatedAt + retentionDays * 86_400_000;

    return [
      {
        session: {
          id: fullId,
          harness: this.id,
          sourceKind: 'local_harness',
          variant: source.variant,
          nativeId: sessionId,
          title,
          preview,
          projectKey: identity?.projectKey,
          projectPath: identity?.projectPath,
          projectName: identity?.projectName,
          gitBranch,
          model,
          createdAt: createdAt ?? fallbackTime,
          updatedAt: finalUpdatedAt,
          ...stats,
          inputTokens: hasUsage ? inputTokens : undefined,
          outputTokens: hasUsage ? outputTokens : undefined,
          storageBytes: source.sizeBytes,
          sourcePath: source.path,
          resumeCommand: source.variant ? undefined : `claude --resume ${sessionId}`,
          expiresAt,
        },
        messages,
      },
    ];
  }
}
