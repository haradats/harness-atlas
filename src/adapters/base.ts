import fs from 'node:fs';
import path from 'node:path';
import type { PathEnv } from '../core/paths.js';
import type {
  AdapterWarning,
  HarnessDetection,
  HarnessDiskSpec,
  HarnessId,
  NormalizedMessage,
  ParsedSessionBundle,
  RetentionPolicy,
  SourceDescriptor,
} from '../core/types.js';

export interface HarnessAdapter {
  readonly id: HarnessId;
  readonly displayName: string;
  detect(env: PathEnv): HarnessDetection;
  getRetentionPolicy(env: PathEnv): RetentionPolicy;
  getDiskRules(env: PathEnv): HarnessDiskSpec;
  scanSources(env: PathEnv, warnings: AdapterWarning[]): Promise<SourceDescriptor[]>;
  parseSource(
    source: SourceDescriptor,
    env: PathEnv,
    warnings: AdapterWarning[],
  ): Promise<ParsedSessionBundle[]>;
}

export function normalizeTimestampMs(raw: unknown): number | undefined {
  if (raw == null) return undefined;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    // Distinguish Unix seconds vs milliseconds vs nanoseconds
    if (raw > 1e16) return Math.round(raw / 1e6);
    if (raw > 1e11) return Math.round(raw);
    return Math.round(raw * 1000);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const asNum = Number(trimmed);
    if (Number.isFinite(asNum) && asNum > 0) return normalizeTimestampMs(asNum);
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

export function safeJsonParse<T = unknown>(raw: unknown): T | undefined {
  if (typeof raw !== 'string') {
    if (raw instanceof Uint8Array) {
      try {
        return JSON.parse(Buffer.from(raw).toString('utf8')) as T;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

export function cleanText(text: string): string {
  return text.replace(/\r\n/g, '\n').trim();
}

export function extractTitleFromText(text: string, fallback: string, maxLen = 80): string {
  const firstLine = text
    .replace(/\s+/g, ' ')
    .trim();
  if (!firstLine) return fallback;
  if (firstLine.length <= maxLen) return firstLine;
  return `${firstLine.slice(0, maxLen - 1)}…`;
}

export function extractPreview(text: string, maxLen = 180): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 1)}…`;
}

export function stringifyCompact(value: unknown, maxLen = 8000): string {
  let str: string;
  if (typeof value === 'string') {
    str = value;
  } else {
    try {
      str = JSON.stringify(value, null, 2);
    } catch {
      str = String(value);
    }
  }
  if (str.length > maxLen) {
    return `${str.slice(0, maxLen)}\n… (truncated ${str.length - maxLen} chars)`;
  }
  return str;
}

export function statSafe(targetPath: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return undefined;
  }
}

export function computeDirBytesSync(dirPath: string): { bytes: number; maxMtimeMs: number } {
  let bytes = 0;
  let maxMtimeMs = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const full = path.join(cur, e.name);
      if (e.isDirectory()) {
        stack.push(full);
      } else {
        const st = statSafe(full);
        if (st && st.isFile()) {
          bytes += st.size;
          if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
        }
      }
    }
  }
  return { bytes, maxMtimeMs };
}

export function countMessageStats(messages: NormalizedMessage[]): {
  messageCount: number;
  userMessageCount: number;
  assistantMessageCount: number;
  toolCallCount: number;
} {
  let userMessageCount = 0;
  let assistantMessageCount = 0;
  let toolCallCount = 0;
  for (const m of messages) {
    if (m.role === 'user') userMessageCount += 1;
    if (m.role === 'assistant') assistantMessageCount += 1;
    if (m.toolCalls) toolCallCount += m.toolCalls.length;
  }
  return {
    messageCount: messages.length,
    userMessageCount,
    assistantMessageCount,
    toolCallCount,
  };
}
