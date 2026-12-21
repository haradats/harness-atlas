import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAtlasService } from '../src/core/service.js';
import type { TrashMover } from '../src/core/trash.js';
import { createAtlasApp } from '../src/server/app.js';

describe('Hono HTTP API', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('serves overview, status, projects, sessions, search, retention, disk, export, and cleanup endpoints', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hatlas-api-'));
    dirs.push(root);
    const homeDir = path.join(root, 'home');
    const claudeProj = path.join(homeDir, '.claude', 'projects', 'C--Work-app');
    fs.mkdirSync(claudeProj, { recursive: true });
    fs.writeFileSync(
      path.join(claudeProj, 's1.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          sessionId: 's1',
          cwd: 'C:\\Work\\app',
          timestamp: '2026-12-01T00:00:00Z',
          message: { role: 'user', content: 'APIのテストを書く' },
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 's1',
          cwd: 'C:\\Work\\app',
          timestamp: '2026-12-01T00:00:05Z',
          message: { role: 'assistant', content: 'Vitestで作成します。' },
        }),
      ].join('\n'),
      'utf8',
    );

    const movedLog: string[] = [];
    const mockTrash: TrashMover = {
      async moveToTrash(paths) {
        const tempTrash = path.join(root, 'mock-trash');
        fs.mkdirSync(tempTrash, { recursive: true });
        for (const p of paths) {
          fs.renameSync(p, path.join(tempTrash, path.basename(p)));
          movedLog.push(p);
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
    const { app, csrfToken } = createAtlasApp(service);
    const mutateHeaders = {
      'Content-Type': 'application/json',
      'X-Harness-Atlas-Token': csrfToken,
      Origin: 'http://127.0.0.1',
      'Sec-Fetch-Site': 'same-origin',
    };

    try {
      const reindexRes = await app.request('/api/reindex', {
        method: 'POST',
        headers: mutateHeaders,
        body: JSON.stringify({ force: false }),
      });
      expect(reindexRes.status).toBe(200);

      const statusRes = await app.request('/api/status');
      const status = (await statusRes.json()) as {
        totalSessions: number;
        totalProjects: number;
        allowCleanup: boolean;
      };
      expect(status.totalSessions).toBe(1);
      expect(status.totalProjects).toBe(1);
      expect(status.allowCleanup).toBe(false);

      const ovRes = await app.request('/api/overview');
      expect(ovRes.status).toBe(200);
      const ov = (await ovRes.json()) as {
        cached: boolean;
        totalSessions: number;
        harnesses: unknown[];
      };
      expect(ov.cached).toBe(false);
      expect(ov.totalSessions).toBe(1);
      expect(ov.harnesses).toHaveLength(6);

      const projectsRes = await app.request('/api/projects');
      const projects = (await projectsRes.json()) as { projects: Array<{ projectKey: string }> };
      expect(projects.projects[0].projectKey).toBe('c:/work/app');

      const detailRes = await app.request(
        `/api/projects/detail?key=${encodeURIComponent('c:/work/app')}`,
      );
      expect(detailRes.status).toBe(200);

      const sessRes = await app.request(`/api/sessions/detail?id=${encodeURIComponent('claude:s1')}`);
      expect(sessRes.status).toBe(200);
      const sessJson = (await sessRes.json()) as { messages: unknown[] };
      expect(sessJson.messages).toHaveLength(2);

      const searchRes = await app.request(`/api/search?q=${encodeURIComponent('テスト')}`);
      expect(searchRes.status).toBe(200);
      const searchJson = (await searchRes.json()) as { total: number };
      expect(searchJson.total).toBe(1);

      const retRes = await app.request('/api/retention');
      expect(retRes.status).toBe(200);
      const retJson = (await retRes.json()) as {
        verifiedAt: string;
        harnesses: Array<{ harness: string; retention: { mode: string } }>;
      };
      expect(retJson.verifiedAt).toBe('2026-12');
      expect(retJson.harnesses).toHaveLength(6);

      const expRes = await app.request('/api/sessions?expiring=1');
      expect(expRes.status).toBe(200);
      const expJson = (await expRes.json()) as { total: number; sessions: unknown[] };
      expect(typeof expJson.total).toBe('number');

      const diskRes = await app.request('/api/disk');
      expect(diskRes.status).toBe(200);
      const diskJson = (await diskRes.json()) as {
        totalBytes: number;
        cached: boolean;
        largestSessions: unknown[];
      };
      // /api/overview already populated the persistent disk cache
      expect(diskJson.totalBytes).toBeGreaterThan(0);
      expect(diskJson.cached).toBe(true);
      expect(diskJson.largestSessions).toHaveLength(1);

      const diskCachedRes = await app.request('/api/disk');
      const diskCachedJson = (await diskCachedRes.json()) as { cached: boolean };
      expect(diskCachedJson.cached).toBe(true);

      const diskRefreshRes = await app.request('/api/disk?refresh=1');
      const diskRefreshJson = (await diskRefreshRes.json()) as { cached: boolean };
      expect(diskRefreshJson.cached).toBe(false);

      // Markdown export endpoint
      const mdRes = await app.request(`/api/sessions/export?id=${encodeURIComponent('claude:s1')}`);
      expect(mdRes.status).toBe(200);
      expect(mdRes.headers.get('content-type')).toContain('text/markdown');
      expect(await mdRes.text()).toContain('APIのテストを書く');

      // Cleanup candidates + Dry-Run plan + execute with mock trash
      const debugDir = path.join(homeDir, '.claude', 'debug');
      fs.mkdirSync(debugDir, { recursive: true });
      fs.writeFileSync(path.join(debugDir, 'debug.log'), 'hello');

      const candsRes = await app.request('/api/cleanup/candidates');
      expect(candsRes.status).toBe(200);
      const candsJson = (await candsRes.json()) as { candidates: Array<{ id: string }> };
      expect(candsJson.candidates.some((c) => c.id === 'dir:claude:logs')).toBe(true);

      const planRes = await app.request('/api/cleanup/plan', {
        method: 'POST',
        headers: mutateHeaders,
        body: JSON.stringify({ candidateIds: ['dir:claude:logs'] }),
      });
      expect(planRes.status).toBe(200);
      const planJson = (await planRes.json()) as { items: unknown[] };
      expect(planJson.items).toHaveLength(1);

      // Default Read-Only mode MUST block cleanup execution with 403
      const blockedExecRes = await app.request('/api/cleanup/execute', {
        method: 'POST',
        headers: mutateHeaders,
        body: JSON.stringify({ candidateIds: ['dir:claude:logs'] }),
      });
      expect(blockedExecRes.status).toBe(403);
      expect(movedLog).toHaveLength(0);

      // Opt-in allowCleanup mode allows execution through mock trash
      const { app: cleanupApp, csrfToken: cleanupToken } = createAtlasApp(service, { allowCleanup: true });
      const execRes = await cleanupApp.request('/api/cleanup/execute', {
        method: 'POST',
        headers: {
          ...mutateHeaders,
          'X-Harness-Atlas-Token': cleanupToken,
        },
        body: JSON.stringify({ candidateIds: ['dir:claude:logs'] }),
      });
      expect(execRes.status).toBe(200);
      expect(movedLog).toHaveLength(1);

      const histRes = await cleanupApp.request('/api/cleanup/history');
      expect(histRes.status).toBe(200);
      const histJson = (await histRes.json()) as { history: unknown[] };
      expect(histJson.history).toHaveLength(1);
    } finally {
      service.close();
    }
  });
});
