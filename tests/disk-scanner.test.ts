import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDefaultAdapters } from '../src/adapters/index.js';
import { scanDiskUsage } from '../src/core/disk-scanner.js';
import { isSensitiveFile } from '../src/core/sqlite-reader.js';
import type { PathEnv } from '../src/core/paths.js';

describe('Disk Scanner', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('separates Antigravity and Gemini CLI without double-counting and classifies safety tiers', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hatlas-disk-'));
    dirs.push(root);
    const homeDir = path.join(root, 'home');
    const env: PathEnv = {
      homeDir,
      appDataDir: path.join(root, 'appdata'),
      localAppDataDir: path.join(root, 'local'),
      cacheDbPath: path.join(root, 'index.sqlite'),
      platform: 'win32',
    };

    const agyBrain = path.join(homeDir, '.gemini', 'antigravity', 'brain', 'abc');
    const agyCache = path.join(homeDir, '.gemini', 'antigravity', 'media_cas');
    const gemChats = path.join(homeDir, '.gemini', 'tmp', 'proj', 'chats');
    const claudeSnap = path.join(homeDir, '.claude', 'file-history');
    const claudeAuth = path.join(homeDir, '.claude', '.credentials.json');
    const hermesTool = path.join(env.localAppDataDir, 'hermes', 'tools', 'chromium');
    const hermesBak = path.join(env.localAppDataDir, 'hermes', 'hermes-agent', 'release', 'win-unpacked.bak');
    const cursorExt = path.join(homeDir, '.cursor', 'extensions', 'demo-ext');

    fs.mkdirSync(agyBrain, { recursive: true });
    fs.mkdirSync(agyCache, { recursive: true });
    fs.mkdirSync(gemChats, { recursive: true });
    fs.mkdirSync(claudeSnap, { recursive: true });
    fs.mkdirSync(hermesTool, { recursive: true });
    fs.mkdirSync(hermesBak, { recursive: true });
    fs.mkdirSync(cursorExt, { recursive: true });

    fs.writeFileSync(path.join(agyBrain, 'transcript.jsonl'), 'a'.repeat(1000));
    fs.writeFileSync(path.join(agyCache, 'blob.bin'), 'b'.repeat(2000));
    fs.writeFileSync(path.join(gemChats, 'session-1.jsonl'), 'c'.repeat(500));
    fs.writeFileSync(path.join(claudeSnap, 'snap1'), 'd'.repeat(700));
    fs.writeFileSync(claudeAuth, '{"secret":"never-read"}');
    fs.writeFileSync(path.join(hermesTool, 'chrome.dll'), 'e'.repeat(1200));
    fs.writeFileSync(path.join(hermesBak, 'old.exe'), 'f'.repeat(800));
    fs.writeFileSync(path.join(cursorExt, 'ext.bin'), 'g'.repeat(400));

    const report = await scanDiskUsage(createDefaultAdapters(), env);
    const agy = report.harnesses.find((h) => h.harness === 'antigravity')!;
    const gem = report.harnesses.find((h) => h.harness === 'gemini-cli')!;
    const claude = report.harnesses.find((h) => h.harness === 'claude')!;
    const hermes = report.harnesses.find((h) => h.harness === 'hermes')!;
    const cursor = report.harnesses.find((h) => h.harness === 'cursor')!;

    expect(agy.totalBytes).toBe(3000);
    expect(agy.reclaimableBytes).toBe(2000);
    expect(gem.totalBytes).toBe(500);
    expect(claude.reviewableBytes).toBe(700);
    expect(hermes.runtimeBytes).toBe(1200);
    expect(hermes.reviewableBytes).toBe(800);
    expect(cursor.runtimeBytes).toBe(400);
    expect(report.runtimeBytes).toBe(1600);
    expect(report.totalBytes).toBe(
      3000 + 500 + 700 + 1200 + 800 + 400 + Buffer.byteLength('{"secret":"never-read"}'),
    );
    expect(isSensitiveFile(claudeAuth)).toBe(true);
  });
});
