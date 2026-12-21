import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDefaultAdapters } from '../src/adapters/index.js';
import { ClaudeAdapter } from '../src/adapters/claude.js';
import { CodexAdapter } from '../src/adapters/codex.js';
import { validateCleanupPath } from '../src/core/cleanup-guard.js';
import { resolvePathEnv, type PathEnv } from '../src/core/paths.js';
import { moveToXdgTrash, renameOrCopySync } from '../src/core/trash.js';
import { createAtlasService } from '../src/core/service.js';
import { createAtlasApp } from '../src/server/app.js';
import { startServer } from '../src/server/index.js';
import {
  assertBindHostAllowed,
  isLoopbackBindHost,
  isPathInsideDir,
} from '../src/server/security.js';

describe('Security guards', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function tempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  function makeEnv(homeDir: string, root: string): PathEnv {
    return {
      homeDir,
      appDataDir: path.join(root, 'appdata'),
      localAppDataDir: path.join(root, 'local'),
      cacheDbPath: path.join(root, 'index.sqlite'),
      platform: process.platform,
    };
  }

  async function withApp(
    run: (ctx: {
      app: ReturnType<typeof createAtlasApp>['app'];
      csrfToken: string;
      root: string;
    }) => Promise<void>,
    opts: { webDistDir?: string } = {},
  ) {
    const root = tempDir('hatlas-sec-');
    const homeDir = path.join(root, 'home');
    fs.mkdirSync(homeDir, { recursive: true });
    const service = createAtlasService({ env: makeEnv(homeDir, root) });
    const { app, csrfToken } = createAtlasApp(service, { webDistDir: opts.webDistDir });
    try {
      await run({ app, csrfToken, root });
    } finally {
      service.close();
    }
  }

  it('rejects non-loopback Host headers and allows loopback hosts', async () => {
    await withApp(async ({ app }) => {
      const denied = await app.request('http://localhost/api/status', {
        headers: { Host: 'evil.example' },
      });
      expect(denied.status).toBe(403);

      for (const host of ['localhost', '127.0.0.1:4321', '[::1]:4321', '[::1]']) {
        const ok = await app.request('http://localhost/api/status', { headers: { Host: host } });
        expect(ok.status).toBe(200);
      }
    });
  });

  it('rejects mutating POSTs that fail CSRF, Origin, Content-Type, or token checks', async () => {
    await withApp(async ({ app, csrfToken }) => {
      const noToken = await app.request('/api/reindex', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(noToken.status).toBe(403);

      const plain = await app.request('/api/reindex', {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain',
          'X-Harness-Atlas-Token': csrfToken,
        },
        body: JSON.stringify({}),
      });
      expect(plain.status).toBe(415);

      const crossOrigin = await app.request('/api/export/markdown', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Harness-Atlas-Token': csrfToken,
          Origin: 'http://evil.example',
        },
        body: JSON.stringify({ sessionIds: [] }),
      });
      expect(crossOrigin.status).toBe(403);

      const crossSite = await app.request('/api/cleanup/execute', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Harness-Atlas-Token': csrfToken,
          'Sec-Fetch-Site': 'cross-site',
        },
        body: JSON.stringify({ candidateIds: ['dir:claude:logs'] }),
      });
      expect(crossSite.status).toBe(403);

      const ok = await app.request('/api/reindex', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Harness-Atlas-Token': csrfToken,
          Origin: 'http://127.0.0.1:4321',
          'Sec-Fetch-Site': 'same-origin',
        },
        body: JSON.stringify({ force: false }),
      });
      expect(ok.status).toBe(200);
    });
  });

  it('refuses non-loopback bind hosts unless explicitly allowed', async () => {
    expect(isLoopbackBindHost('127.0.0.1')).toBe(true);
    expect(isLoopbackBindHost('localhost')).toBe(true);
    expect(isLoopbackBindHost('::1')).toBe(true);
    expect(() => assertBindHostAllowed('0.0.0.0', false)).toThrow(/non-loopback/);
    expect(() => assertBindHostAllowed('0.0.0.0', true)).not.toThrow();
    await expect(startServer({ host: '0.0.0.0', noIndex: true })).rejects.toThrow(/non-loopback/);
  });

  it('blocks directories that contain protected descendants and rejects symlink escapes', () => {
    const root = tempDir('hatlas-guard-');
    const homeDir = path.join(root, 'home');
    const env = makeEnv(homeDir, root);
    const adapters = createDefaultAdapters();
    const cacheDir = path.join(homeDir, '.claude', 'cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, 'blob.bin'), 'cache');
    expect(validateCleanupPath(cacheDir, adapters, env).ok).toBe(true);

    fs.writeFileSync(path.join(cacheDir, '.credentials.json'), '{}');
    const blocked = validateCleanupPath(cacheDir, adapters, env);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.reason).toMatch(/credentials|Protected/i);

    const dbDir = path.join(homeDir, '.claude', 'debug');
    fs.mkdirSync(dbDir, { recursive: true });
    fs.writeFileSync(path.join(dbDir, 'run.log'), 'log');
    fs.writeFileSync(path.join(dbDir, 'state.sqlite'), 'db');
    const dbBlocked = validateCleanupPath(dbDir, adapters, env);
    expect(dbBlocked.ok).toBe(false);

    const outside = path.join(root, 'outside');
    fs.mkdirSync(path.join(outside, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'nested', 'a.log'), 'x');
    const linkParent = path.join(homeDir, '.claude', 'image-cache');
    try {
      fs.symlinkSync(outside, linkParent);
    } catch {
      return;
    }
    const escaped = validateCleanupPath(path.join(linkParent, 'nested'), adapters, env);
    expect(escaped.ok).toBe(false);
  });

  it('writes XDG trashinfo, avoids collisions, and copies across EXDEV', () => {
    const root = tempDir('hatlas-trash-');
    const trashDir = path.join(root, 'Trash');
    const srcDir = path.join(root, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    const first = path.join(srcDir, 'same.log');
    fs.writeFileSync(first, 'one');
    const moved1 = moveToXdgTrash(first, { trashDir, now: new Date('2026-12-21T12:00:00') });
    expect(fs.existsSync(first)).toBe(false);
    expect(fs.existsSync(moved1.destPath)).toBe(true);
    const info = fs.readFileSync(moved1.trashinfoPath, 'utf8');
    expect(info).toContain('[Trash Info]');
    expect(info).toContain('DeletionDate=2026-12-21T12:00:00');
    const pathLine = info.split(/\r?\n/).find((line) => line.startsWith('Path='));
    expect(pathLine).toBeDefined();
    expect(decodeURIComponent(pathLine!.slice('Path='.length))).toBe(path.resolve(first));

    const secondDir = path.join(root, 'src2');
    fs.mkdirSync(secondDir, { recursive: true });
    const second = path.join(secondDir, 'same.log');
    fs.writeFileSync(second, 'two');
    const moved2 = moveToXdgTrash(second, { trashDir });
    expect(moved2.trashName).not.toBe(moved1.trashName);
    expect(fs.existsSync(moved2.destPath)).toBe(true);

    const exdevSrc = path.join(root, 'exdev.txt');
    const exdevDest = path.join(root, 'exdev-dest.txt');
    fs.writeFileSync(exdevSrc, 'payload');
    renameOrCopySync(exdevSrc, exdevDest, () => {
      const err = new Error('cross-device') as NodeJS.ErrnoException;
      err.code = 'EXDEV';
      throw err;
    });
    expect(fs.existsSync(exdevSrc)).toBe(false);
    expect(fs.readFileSync(exdevDest, 'utf8')).toBe('payload');
  });

  it('does not serve sibling directories that share a static-root prefix', async () => {
    const root = tempDir('hatlas-static-');
    const webDistDir = path.join(root, 'web');
    const sibling = path.join(root, 'web-secret');
    fs.mkdirSync(webDistDir, { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });
    fs.writeFileSync(path.join(webDistDir, 'index.html'), '<html><head></head><body>ui</body></html>');
    fs.writeFileSync(path.join(sibling, 'leak.txt'), 'TOP-SECRET-SIBLING');

    expect(isPathInsideDir(webDistDir, path.join(sibling, 'leak.txt'))).toBe(false);
    expect(isPathInsideDir(webDistDir, path.join(webDistDir, 'index.html'))).toBe(true);

    await withApp(async ({ app }) => {
      const res = await app.request('/../web-secret/leak.txt');
      const text = await res.text();
      expect(text).not.toContain('TOP-SECRET-SIBLING');
    }, { webDistDir });
  });

  it('honors CLAUDE_CONFIG_DIR and CODEX_HOME on a real user home, not fixture homes', () => {
    const resolved = resolvePathEnv({
      homeDir: '/tmp/fixture-home',
      claudeConfigDir: '/tmp/custom-claude',
      codexHome: '/tmp/custom-codex',
    });
    expect(resolved.claudeConfigDir).toBe(path.resolve('/tmp/custom-claude'));
    expect(resolved.codexHome).toBe(path.resolve('/tmp/custom-codex'));

    const adapterEnv: PathEnv = {
      homeDir: '/tmp/fixture-home',
      appDataDir: '/tmp/appdata',
      localAppDataDir: '/tmp/local',
      cacheDbPath: '/tmp/index.sqlite',
      platform: 'linux',
      claudeConfigDir: '/tmp/custom-claude',
      codexHome: '/tmp/custom-codex',
    };
    const claudeRoot = new ClaudeAdapter().getDiskRules(adapterEnv).rules[0]?.rootPath;
    const codexRoot = new CodexAdapter().getDiskRules(adapterEnv).rules[0]?.rootPath;
    expect(claudeRoot).toBe('/tmp/custom-claude');
    expect(codexRoot).toBe('/tmp/custom-codex');
  });
});
