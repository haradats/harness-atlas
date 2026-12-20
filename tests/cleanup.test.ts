import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDefaultAdapters } from '../src/adapters/index.js';
import { validateCleanupPath } from '../src/core/cleanup-guard.js';
import {
  buildCleanupPlan,
  discoverCleanupCandidates,
  executeCleanupPlan,
} from '../src/core/cleanup.js';
import { exportSessionToFile, renderSessionMarkdown } from '../src/core/exporter.js';
import { AtlasIndexDb } from '../src/core/index-db.js';
import type { PathEnv } from '../src/core/paths.js';
import { withLockedDirFallback, type TrashMover } from '../src/core/trash.js';

describe('Guided Safe Cleanup & Markdown Export', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function setupFixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hatlas-clean-'));
    dirs.push(root);
    const homeDir = path.join(root, 'home');
    const localAppDataDir = path.join(root, 'local');
    const appDataDir = path.join(root, 'appdata');
    const env: PathEnv = {
      homeDir,
      localAppDataDir,
      appDataDir,
      cacheDbPath: path.join(root, 'cache', 'index.sqlite'),
      platform: 'win32',
    };
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(localAppDataDir, { recursive: true });
    fs.mkdirSync(appDataDir, { recursive: true });
    return { root, env, adapters: createDefaultAdapters() };
  }

  it('strictly blocks sensitive, config, DB, runtime, root, outside, and Codex rollout paths', () => {
    const { root, env, adapters } = setupFixture();

    const outside = path.join(root, 'outside.txt');
    const claudeRoot = path.join(env.homeDir, '.claude');
    const claudeAuth = path.join(claudeRoot, '.credentials.json');
    const claudeSettings = path.join(claudeRoot, 'settings.json');
    const claudeDebug = path.join(claudeRoot, 'debug');
    const codexSessions = path.join(env.homeDir, '.codex', 'sessions', 'r1.jsonl');
    const codexCache = path.join(env.homeDir, '.codex', 'cache');
    const hermesDb = path.join(env.localAppDataDir, 'hermes', 'state.db');
    const hermesRuntime = path.join(env.localAppDataDir, 'hermes', 'tools', 'chromium');
    const hermesBak = path.join(env.localAppDataDir, 'hermes', 'hermes-agent', 'release', 'win-unpacked.bak');
    const hermesAudio = path.join(env.localAppDataDir, 'hermes', 'audio_cache');

    for (const d of [claudeDebug, codexCache, hermesRuntime, hermesBak, hermesAudio, path.dirname(codexSessions)]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.writeFileSync(outside, 'nope');
    fs.writeFileSync(claudeAuth, '{}');
    fs.writeFileSync(claudeSettings, '{}');
    fs.writeFileSync(path.join(claudeDebug, 'd.log'), 'log');
    fs.writeFileSync(codexSessions, '{}');
    fs.writeFileSync(path.join(codexCache, 'c.bin'), 'cache');
    fs.writeFileSync(hermesDb, 'db');
    fs.writeFileSync(path.join(hermesRuntime, 'chrome.dll'), 'bin');
    fs.writeFileSync(path.join(hermesBak, 'old.exe'), 'bak');
    fs.writeFileSync(path.join(hermesAudio, 'a.mp3'), 'aud');

    // Blocked cases
    expect(validateCleanupPath(outside, adapters, env).ok).toBe(false);
    expect(validateCleanupPath(claudeRoot, adapters, env).ok).toBe(false);
    expect(validateCleanupPath(claudeAuth, adapters, env).ok).toBe(false);
    expect(validateCleanupPath(claudeSettings, adapters, env).ok).toBe(false);
    expect(validateCleanupPath(codexSessions, adapters, env).ok).toBe(false);
    expect(validateCleanupPath(hermesDb, adapters, env).ok).toBe(false);
    expect(validateCleanupPath(hermesRuntime, adapters, env).ok).toBe(false);

    // Allowed safe/reviewable cases
    expect(validateCleanupPath(claudeDebug, adapters, env).ok).toBe(true);
    expect(validateCleanupPath(codexCache, adapters, env).ok).toBe(true);
    expect(validateCleanupPath(hermesAudio, adapters, env).ok).toBe(true);
    expect(validateCleanupPath(hermesBak, adapters, env).ok).toBe(true);
  });

  it('exports Markdown with YAML frontmatter BEFORE moving session file to temp trash and logs history', async () => {
    const { root, env, adapters } = setupFixture();
    const db = new AtlasIndexDb(env.cacheDbPath);

    try {
      const claudeProj = path.join(env.homeDir, '.claude', 'projects', 'C--Work-demo');
      fs.mkdirSync(claudeProj, { recursive: true });
      const sessFile = path.join(claudeProj, 's-old.jsonl');
      fs.writeFileSync(sessFile, 'hello world transcript', 'utf8');

      const debugDir = path.join(env.homeDir, '.claude', 'debug');
      fs.mkdirSync(debugDir, { recursive: true });
      fs.writeFileSync(path.join(debugDir, 'run.log'), 'x'.repeat(2048), 'utf8');

      const oldTime = Date.now() - 120 * 86_400_000;
      db.upsertSourceAndSessions(
        {
          sourceKey: 'claude:demo:s-old',
          harness: 'claude',
          kind: 'file',
          path: sessFile,
          mtimeMs: oldTime,
          sizeBytes: 22,
        },
        [
          {
            session: {
              id: 'claude:s-old',
              harness: 'claude',
              sourceKind: 'local_harness',
              nativeId: 's-old',
              title: 'Old Claude Session',
              preview: 'hello',
              projectKey: 'c:/work/demo',
              projectPath: 'C:/Work/demo',
              projectName: 'demo',
              createdAt: oldTime,
              updatedAt: oldTime,
              expiresAt: oldTime + 30 * 86_400_000,
              messageCount: 1,
              userMessageCount: 1,
              assistantMessageCount: 0,
              toolCallCount: 0,
              storageBytes: 22,
              sourcePath: sessFile,
            },
            messages: [
              { seq: 0, role: 'user', content: '重要な設計メモを保存', thinking: 'think step', timestamp: oldTime },
            ],
          },
        ],
      );

      // Verify Markdown renderer
      const detail = db.getSessionDetail('claude:s-old')!;
      const md = renderSessionMarkdown(detail);
      expect(md).toContain('---');
      expect(md).toContain('harness: "claude"');
      expect(md).toContain('重要な設計メモを保存');
      expect(md).toContain('Thinking');

      const exportDir = path.join(root, 'exports');
      const directExp = exportSessionToFile(detail, exportDir);
      expect(fs.existsSync(directExp.filePath)).toBe(true);

      // Discover & plan cleanup
      const candidates = discoverCleanupCandidates(adapters, db, env);
      const debugCand = candidates.find((c) => c.id === 'dir:claude:logs')!;
      const sessCand = candidates.find((c) => c.id === 'session:claude:s-old')!;
      expect(debugCand).toBeDefined();
      expect(sessCand).toBeDefined();
      expect(sessCand.canTrash).toBe(true);
      expect(debugCand.oldestMtimeMs).toBeGreaterThan(0);
      expect(sessCand.oldestMtimeMs).toBe(oldTime);

      const plan = buildCleanupPlan([debugCand.id, sessCand.id], candidates, adapters, env);
      expect(plan.items).toHaveLength(2);
      expect(plan.exportableSessionIds).toEqual(['claude:s-old']);

      // Mock trash mover copying into temp trash dir
      const tempTrash = path.join(root, 'trash');
      fs.mkdirSync(tempTrash, { recursive: true });
      const mockTrash: TrashMover = {
        async moveToTrash(paths) {
          const moved: string[] = [];
          for (const p of paths) {
            const dest = path.join(tempTrash, path.basename(p));
            fs.renameSync(p, dest);
            moved.push(p);
          }
          return { moved, failed: [] };
        },
      };

      const res = await executeCleanupPlan(plan, {
        db,
        adapters,
        env,
        trashMover: mockTrash,
        exportSessionsFirst: true,
        exportDir,
      });

      expect(res.moved).toHaveLength(2);
      expect(res.failed).toHaveLength(0);
      expect(res.exported).toHaveLength(1);
      expect(fs.existsSync(res.exported[0].filePath)).toBe(true);
      expect(fs.existsSync(sessFile)).toBe(false);
      expect(fs.existsSync(debugDir)).toBe(false);
      expect(fs.existsSync(path.join(tempTrash, 's-old.jsonl'))).toBe(true);

      const history = db.listCleanupHistory();
      expect(history).toHaveLength(1);
      expect(history[0].action).toBe('cleanup');
      expect(history[0].itemCount).toBe(2);
    } finally {
      db.close();
    }
  });

  it('falls back to per-file moves when a directory contains a locked file and measures partial bytesFreed', async () => {
    const { root, env, adapters } = setupFixture();
    const db = new AtlasIndexDb(env.cacheDbPath);

    try {
      const logDir = path.join(env.homeDir, '.claude', 'debug');
      fs.mkdirSync(logDir, { recursive: true });
      const fileA = path.join(logDir, 'a.bin');
      const fileB = path.join(logDir, 'b.bin');
      const locked = path.join(logDir, 'locked.log');
      fs.writeFileSync(fileA, 'a'.repeat(1000));
      fs.writeFileSync(fileB, 'b'.repeat(2000));
      fs.writeFileSync(locked, 'l'.repeat(500));

      const tempTrash = path.join(root, 'trash');
      fs.mkdirSync(tempTrash, { recursive: true });

      const mover = withLockedDirFallback(async (paths) => {
        const moved: string[] = [];
        const failed: Array<{ path: string; error: string }> = [];
        for (const p of paths) {
          if (p === logDir || p === locked) {
            failed.push({ path: p, error: 'EBUSY: resource busy or locked' });
          } else {
            fs.renameSync(p, path.join(tempTrash, path.basename(p)));
            moved.push(p);
          }
        }
        return { moved, failed };
      });

      const candidates = discoverCleanupCandidates(adapters, db, env);
      const logCand = candidates.find((c) => c.id === 'dir:claude:logs')!;
      const plan = buildCleanupPlan([logCand.id], candidates, adapters, env);
      const res = await executeCleanupPlan(plan, {
        db,
        adapters,
        env,
        trashMover: mover,
      });

      expect(res.moved).toContain(fileA);
      expect(res.moved).toContain(fileB);
      expect(res.failed.map((f) => f.path)).toEqual([locked]);
      expect(res.bytesFreed).toBe(3000);
      expect(fs.existsSync(fileA)).toBe(false);
      expect(fs.existsSync(fileB)).toBe(false);
      expect(fs.existsSync(locked)).toBe(true);
    } finally {
      db.close();
    }
  });
});
