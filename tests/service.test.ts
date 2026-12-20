import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAtlasService } from '../src/core/service.js';
import type { TrashMover } from '../src/core/trash.js';

describe('AtlasService', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('produces overview, caches disk report, invalidates persisted cache on cleanup, and logs exports', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hatlas-svc-'));
    dirs.push(root);
    const homeDir = path.join(root, 'home');
    const claudeProj = path.join(homeDir, '.claude', 'projects', 'C--Work-svc');
    const claudeCache = path.join(homeDir, '.claude', 'cache');
    fs.mkdirSync(claudeProj, { recursive: true });
    fs.mkdirSync(claudeCache, { recursive: true });

    const sessFile = path.join(claudeProj, 's1.jsonl');
    fs.writeFileSync(
      sessFile,
      [
        JSON.stringify({
          type: 'user',
          sessionId: 's1',
          cwd: 'C:\\Work\\svc',
          timestamp: '2026-12-01T00:00:00Z',
          message: { role: 'user', content: 'Service test message' },
        }),
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(path.join(claudeCache, 'blob.bin'), 'x'.repeat(4096), 'utf8');

    const mockTrash: TrashMover = {
      async moveToTrash(paths) {
        const trash = path.join(root, 'trash');
        fs.mkdirSync(trash, { recursive: true });
        for (const p of paths) {
          fs.renameSync(p, path.join(trash, path.basename(p)));
        }
        return { moved: paths, failed: [] };
      },
    };

    const service = createAtlasService({
      env: {
        homeDir,
        appDataDir: path.join(root, 'appdata'),
        localAppDataDir: path.join(root, 'local'),
        cacheDbPath: path.join(root, 'index.sqlite'),
        platform: 'win32',
      },
      trashMover: mockTrash,
    });

    try {
      // Cold overview auto-indexes & runs initial live disk scan
      const ov1 = await service.getOverview();
      expect(ov1.cached).toBe(false);
      expect(ov1.totalSessions).toBe(1);
      expect(ov1.reclaimableBytes).toBe(4096);
      const claudeRow = ov1.harnesses.find((h) => h.harness === 'claude')!;
      expect(claudeRow.sessionCount).toBe(1);
      expect(claudeRow.reclaimableBytes).toBe(4096);

      // Second overview reads persisted/in-memory cache instantaneously
      const ov2 = await service.getOverview();
      expect(ov2.cached).toBe(true);

      // Export session via service logs history
      const exp = service.exportSessions(['claude:s1'], { outDir: path.join(root, 'exports') });
      expect(exp.exported).toHaveLength(1);
      expect(service.listCleanupHistory()[0].action).toBe('export');

      // Cleanup invalidates persisted disk cache so next overview rescans fresh freed bytes
      const res = await service.executeCleanup({ candidateIds: ['dir:claude:caches'] });
      expect(res.moved).toHaveLength(1);
      expect(service.db.getCachedDiskReport()).toBeUndefined();

      const ov3 = await service.getOverview({ ensureIndexed: false });
      expect(ov3.cached).toBe(false);
      expect(ov3.reclaimableBytes).toBe(0);
    } finally {
      service.close();
    }
  });
});
