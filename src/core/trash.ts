import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isSensitiveFile } from './sqlite-reader.js';

const FALLBACK_PROTECTED_CONFIGS = new Set([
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

const FALLBACK_PROTECTED_DB = /\.(sqlite|sqlite3|db|vscdb)(-wal|-shm|\.backup)?$/i;

export interface TrashMoveResult {
  moved: string[];
  failed: Array<{ path: string; error: string }>;
}

export type RawTrashFn = (paths: string[]) => Promise<TrashMoveResult>;

export interface TrashMover {
  moveToTrash(paths: string[]): Promise<TrashMoveResult>;
}

function collectSafeChildFiles(dirPath: string): string[] {
  const files: string[] = [];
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
      } else if (e.isFile()) {
        const base = e.name.toLowerCase();
        if (
          isSensitiveFile(full) ||
          FALLBACK_PROTECTED_CONFIGS.has(base) ||
          FALLBACK_PROTECTED_DB.test(base)
        ) {
          continue;
        }
        files.push(full);
      }
    }
  }
  return files;
}

/**
 * Wrap a raw trash mover so that if deleting a directory fails (e.g. a single
 * file inside is locked by a running harness process), unlocked child files are
 * moved individually instead of aborting the whole folder.
 */
export function withLockedDirFallback(
  rawMove: RawTrashFn,
  opts: { batchSize?: number } = {},
): TrashMover {
  const batchSize = Math.max(1, opts.batchSize ?? 100);

  return {
    async moveToTrash(paths: string[]): Promise<TrashMoveResult> {
      const unique = [...new Set(paths.filter(Boolean))];
      if (unique.length === 0) return { moved: [], failed: [] };

      const firstPass = await rawMove(unique);
      if (firstPass.failed.length === 0) return firstPass;

      const moved: string[] = [...firstPass.moved];
      const failed: Array<{ path: string; error: string }> = [];

      for (const fail of firstPass.failed) {
        let st: fs.Stats;
        try {
          st = fs.lstatSync(fail.path);
        } catch {
          failed.push(fail);
          continue;
        }
        if (st.isSymbolicLink() || !st.isDirectory()) {
          failed.push(fail);
          continue;
        }

        const children = collectSafeChildFiles(fail.path);
        if (children.length === 0) {
          failed.push(fail);
          continue;
        }

        let dirChildFailures = 0;
        for (let i = 0; i < children.length; i += batchSize) {
          const batch = children.slice(i, i + batchSize);
          const sub = await rawMove(batch);
          moved.push(...sub.moved);
          if (sub.failed.length > 0) {
            failed.push(...sub.failed);
            dirChildFailures += sub.failed.length;
          }
        }

        // If every child file succeeded, try removing the now-empty directory too
        if (dirChildFailures === 0) {
          try {
            const emptyRes = await rawMove([fail.path]);
            if (emptyRes.moved.length > 0) moved.push(...emptyRes.moved);
          } catch {
            // ignore if directory handle itself is still held open
          }
        }
      }

      return { moved, failed };
    },
  };
}

function moveToWindowsRecycleBin(targetPaths: string[]): Promise<TrashMoveResult> {
  return new Promise((resolve) => {
    const script = [
      'Add-Type -AssemblyName Microsoft.VisualBasic',
      '$raw = [Console]::In.ReadToEnd()',
      '$items = ConvertFrom-Json -InputObject $raw',
      '$moved = @()',
      '$failed = @()',
      'foreach ($p in $items) {',
      '  try {',
      '    if (Test-Path -LiteralPath $p -PathType Container) {',
      '      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)',
      '      $moved += $p',
      '    } elseif (Test-Path -LiteralPath $p -PathType Leaf) {',
      '      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)',
      '      $moved += $p',
      '    } else {',
      '      $failed += @{ path = $p; error = "Path not found" }',
      '    }',
      '  } catch {',
      '    $failed += @{ path = $p; error = $_.Exception.Message }',
      '  }',
      '}',
      '@{ moved = $moved; failed = $failed } | ConvertTo-Json -Depth 4 -Compress',
    ].join('; ');

    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      resolve({
        moved: [],
        failed: targetPaths.map((p) => ({ path: p, error: err.message })),
      });
    });
    child.on('close', (code) => {
      try {
        const lastLine = stdout.trim().split(/\r?\n/).pop() ?? '';
        const parsed = JSON.parse(lastLine) as {
          moved?: string[];
          failed?: Array<{ path: string; error: string }>;
        };
        const moved = Array.isArray(parsed.moved) ? parsed.moved : [];
        const failed = Array.isArray(parsed.failed) ? parsed.failed : [];
        resolve({ moved, failed });
      } catch {
        resolve({
          moved: [],
          failed: targetPaths.map((p) => ({
            path: p,
            error: stderr.trim() || `PowerShell exited with code ${code}`,
          })),
        });
      }
    });

    // Pass paths strictly via stdin JSON — never interpolated into shell arguments
    child.stdin.write(JSON.stringify(targetPaths), 'utf8');
    child.stdin.end();
  });
}

function moveToMacTrash(targetPaths: string[]): Promise<TrashMoveResult> {
  return new Promise((resolve) => {
    const moved: string[] = [];
    const failed: Array<{ path: string; error: string }> = [];

    const next = (idx: number) => {
      if (idx >= targetPaths.length) {
        resolve({ moved, failed });
        return;
      }
      const p = targetPaths[idx];
      const escaped = p.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
      const child = spawn('osascript', ['-e', `tell application "Finder" to delete POSIX file "${escaped}"`], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let errText = '';
      child.stderr.on('data', (c: Buffer) => {
        errText += c.toString('utf8');
      });
      child.on('error', (err) => {
        failed.push({ path: p, error: err.message });
        next(idx + 1);
      });
      child.on('close', (code) => {
        if (code === 0) moved.push(p);
        else failed.push({ path: p, error: errText.trim() || `osascript exited ${code}` });
        next(idx + 1);
      });
    };
    next(0);
  });
}

function moveToLinuxTrash(targetPaths: string[]): Promise<TrashMoveResult> {
  return new Promise((resolve) => {
    const moved: string[] = [];
    const failed: Array<{ path: string; error: string }> = [];

    const fallbackXdg = (p: string) => {
      const filesDir = path.join(os.homedir(), '.local', 'share', 'Trash', 'files');
      fs.mkdirSync(filesDir, { recursive: true });
      const dest = path.join(filesDir, `${Date.now()}_${path.basename(p)}`);
      fs.renameSync(p, dest);
    };

    const next = (idx: number) => {
      if (idx >= targetPaths.length) {
        resolve({ moved, failed });
        return;
      }
      const p = targetPaths[idx];
      const child = spawn('gio', ['trash', '--', p], { stdio: ['ignore', 'ignore', 'pipe'] });
      let errText = '';
      child.stderr.on('data', (c: Buffer) => {
        errText += c.toString('utf8');
      });
      child.on('error', () => {
        try {
          fallbackXdg(p);
          moved.push(p);
        } catch (err) {
          failed.push({ path: p, error: err instanceof Error ? err.message : String(err) });
        }
        next(idx + 1);
      });
      child.on('close', (code) => {
        if (code === 0) {
          moved.push(p);
        } else {
          try {
            fallbackXdg(p);
            moved.push(p);
          } catch (err) {
            failed.push({
              path: p,
              error: errText.trim() || (err instanceof Error ? err.message : String(err)),
            });
          }
        }
        next(idx + 1);
      });
    };
    next(0);
  });
}

export function createOsTrashMover(platform: NodeJS.Platform = process.platform): TrashMover {
  const raw: RawTrashFn = (paths: string[]) => {
    if (platform === 'win32') return moveToWindowsRecycleBin(paths);
    if (platform === 'darwin') return moveToMacTrash(paths);
    return moveToLinuxTrash(paths);
  };
  return withLockedDirFallback(raw);
}
