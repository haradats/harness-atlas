import fs from 'node:fs';
import path from 'node:path';
import type { HarnessAdapter } from '../adapters/base.js';
import { statSafe } from '../adapters/base.js';
import type { PathEnv } from './paths.js';
import { isSensitiveFile } from './sqlite-reader.js';
import type { DiskCategory, HarnessId } from './types.js';

const PROTECTED_CONFIG_BASENAMES = new Set([
  'settings.json',
  'config.toml',
  'config.yaml',
  'config.yml',
  'mcp.json',
  'projects.json',
  'soul.md',
  'hooks.json',
  'cli-config.json',
  'keybindings.json',
]);

const PROTECTED_DB_REGEX = /\.(sqlite|sqlite3|db|vscdb)(-wal|-shm|\.backup)?$/i;

export type CleanupValidationResult =
  | {
      ok: true;
      resolvedPath: string;
      harness: HarnessId;
      category: DiskCategory;
      bytes: number;
      fileCount: number;
      isDirectory: boolean;
    }
  | {
      ok: false;
      reason: string;
    };

function realpathSafe(targetPath: string): string | undefined {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return undefined;
  }
}

function isProtectedBasename(filePath: string): string | undefined {
  const baseLower = path.basename(filePath).toLowerCase();
  if (isSensitiveFile(filePath)) return `Protected credential/secret file: ${path.basename(filePath)}`;
  if (PROTECTED_CONFIG_BASENAMES.has(baseLower)) {
    return `Protected configuration file: ${path.basename(filePath)}`;
  }
  if (PROTECTED_DB_REGEX.test(baseLower)) {
    return `Protected database file: ${path.basename(filePath)}`;
  }
  return undefined;
}

function findProtectedDescendant(dirPath: string): string | undefined {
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
      const full = path.join(cur, e.name);
      const protectedReason = isProtectedBasename(full);
      if (protectedReason) return `${protectedReason} (${full})`;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) stack.push(full);
    }
  }
  return undefined;
}

function escapesRootViaRealpath(targetPath: string, rootPath: string, isWin: boolean): boolean {
  const realTarget = realpathSafe(targetPath);
  const realRoot = realpathSafe(rootPath);
  if (!realTarget || !realRoot) return true;
  const norm = (p: string) => (isWin ? p.toLowerCase() : p);
  const rel = path.relative(norm(realRoot), norm(realTarget));
  return rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

function countFilesSync(dirPath: string): { bytes: number; fileCount: number } {
  let bytes = 0;
  let fileCount = 0;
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
          fileCount += 1;
        }
      }
    }
  }
  return { bytes, fileCount };
}

/**
 * Strict backend guardrail ensuring cleanup NEVER touches:
 * - paths outside detected harness roots
 * - harness root directories themselves
 * - symlinks
 * - credential/secret files
 * - configuration files
 * - SQLite databases and WAL/SHM sidecars
 * - runtime binaries/extensions (except explicit *.bak snapshot builds)
 * - Codex sessions/ rollouts (must use `codex delete <id>`)
 */
export function validateCleanupPath(
  targetPath: string,
  adapters: HarnessAdapter[],
  env: PathEnv,
): CleanupValidationResult {
  if (!targetPath || typeof targetPath !== 'string') {
    return { ok: false, reason: 'Empty target path' };
  }

  const resolved = path.resolve(targetPath);
  const st = statSafe(resolved);
  if (!st) {
    return { ok: false, reason: 'Path does not exist' };
  }
  if (st.isSymbolicLink()) {
    return { ok: false, reason: 'Refusing to remove symbolic link' };
  }

  const protectedSelf = isProtectedBasename(resolved);
  if (protectedSelf) {
    return { ok: false, reason: protectedSelf };
  }

  const isWin = env.platform === 'win32';
  const norm = (p: string) => (isWin ? path.resolve(p).toLowerCase() : path.resolve(p));
  const resolvedNorm = norm(resolved);

  for (const adapter of adapters) {
    const spec = adapter.getDiskRules(env);
    for (const rule of spec.rules) {
      const rootNorm = norm(rule.rootPath);
      if (resolvedNorm === rootNorm) {
        return { ok: false, reason: `Refusing to remove harness root directory: ${rule.label}` };
      }

      const rel = path.relative(rule.rootPath, resolved);
      if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
        continue;
      }

      const relPosix = rel.replace(/\\/g, '/').toLowerCase();
      const top = relPosix.split('/')[0];

      // Check Codex rollout protection
      if (adapter.id === 'codex' && (top === 'sessions' || top === 'archived_sessions')) {
        return {
          ok: false,
          reason: 'Codex sessions must be removed with "codex delete <id>" to keep state_*.sqlite consistent.',
        };
      }

      // Check excludeNames (e.g. avoid touching antigravity* via gemini-cli rule)
      if (rule.excludeNames?.some((n) => n.toLowerCase() === top)) {
        continue;
      }

      const category = rule.classify(relPosix, st.isDirectory());
      if (category === 'runtime') {
        return {
          ok: false,
          reason: `Protected runtime/extension path (${adapter.displayName})`,
        };
      }

      if (escapesRootViaRealpath(resolved, rule.rootPath, isWin)) {
        return {
          ok: false,
          reason: 'Refusing path whose real location escapes the harness root (symlink or reparse point)',
        };
      }

      if (st.isDirectory()) {
        const nested = findProtectedDescendant(resolved);
        if (nested) {
          return {
            ok: false,
            reason: `Directory contains ${nested}`,
          };
        }
      }

      const sizeInfo = st.isDirectory()
        ? countFilesSync(resolved)
        : { bytes: st.size, fileCount: 1 };

      return {
        ok: true,
        resolvedPath: resolved,
        harness: adapter.id,
        category,
        bytes: sizeInfo.bytes,
        fileCount: sizeInfo.fileCount,
        isDirectory: st.isDirectory(),
      };
    }
  }

  return { ok: false, reason: 'Path is outside all known harness roots' };
}

export function measureDirSafe(dirPath: string): {
  bytes: number;
  fileCount: number;
  minMtimeMs: number;
  maxMtimeMs: number;
} {
  let bytes = 0;
  let fileCount = 0;
  let minMtimeMs = Number.POSITIVE_INFINITY;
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
          fileCount += 1;
          if (st.mtimeMs > 0 && st.mtimeMs < minMtimeMs) minMtimeMs = st.mtimeMs;
          if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
        }
      }
    }
  }
  return {
    bytes,
    fileCount,
    minMtimeMs: Number.isFinite(minMtimeMs) ? minMtimeMs : maxMtimeMs,
    maxMtimeMs,
  };
}
