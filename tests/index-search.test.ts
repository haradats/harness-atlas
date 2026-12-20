import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AtlasIndexDb } from '../src/core/index-db.js';
import { normalizeProjectIdentity } from '../src/core/paths.js';
import type { ParsedSessionBundle, SourceDescriptor } from '../src/core/types.js';

describe('AtlasIndexDb & Search', () => {
  let tmpDir: string;
  let db: AtlasIndexDb;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hatlas-idx-'));
    db = new AtlasIndexDb(path.join(tmpDir, 'index.sqlite'));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('normalizes Windows, backslash, and file:/// URIs into identical canonical projectKeys', () => {
    const a = normalizeProjectIdentity('C:\\Work\\MyRepo\\', 'win32');
    const b = normalizeProjectIdentity('file:///c%3A/Work/MyRepo', 'win32');
    const c = normalizeProjectIdentity('c:/work/myrepo', 'win32');
    expect(a?.projectKey).toBe('c:/work/myrepo');
    expect(b?.projectKey).toBe(a?.projectKey);
    expect(c?.projectKey).toBe(a?.projectKey);
  });

  it('aggregates projects across harnesses and supports Japanese short + trigram FTS5 search', () => {
    const src1: SourceDescriptor = {
      sourceKey: 's1',
      harness: 'claude',
      kind: 'file',
      path: 'C:/fake/s1.jsonl',
      mtimeMs: 1000,
      sizeBytes: 500,
    };
    const b1: ParsedSessionBundle = {
      session: {
        id: 'claude:1',
        harness: 'claude',
        sourceKind: 'local_harness',
        nativeId: '1',
        title: 'ディスク容量の整理',
        preview: 'キャッシュを削除する準備',
        projectKey: 'c:/work/myrepo',
        projectPath: 'C:/Work/MyRepo',
        projectName: 'MyRepo',
        createdAt: 1700000000000,
        updatedAt: 1700000100000,
        messageCount: 2,
        userMessageCount: 1,
        assistantMessageCount: 1,
        toolCallCount: 0,
        storageBytes: 500,
        sourcePath: src1.path,
      },
      messages: [
        { seq: 0, role: 'user', content: 'AIの履歴検索を実装したい' },
        { seq: 1, role: 'assistant', content: 'SQLite FTS5 trigram と claude-code 対応を入れます。' },
      ],
    };

    const src2: SourceDescriptor = {
      sourceKey: 's2',
      harness: 'cursor',
      kind: 'file',
      path: 'C:/fake/s2.vscdb',
      mtimeMs: 2000,
      sizeBytes: 800,
    };
    const b2: ParsedSessionBundle = {
      session: {
        id: 'cursor:2',
        harness: 'cursor',
        sourceKind: 'local_harness',
        nativeId: '2',
        title: 'UIレイアウト',
        preview: 'Sidebar styling',
        projectKey: 'c:/work/myrepo',
        projectPath: 'C:/Work/MyRepo',
        projectName: 'MyRepo',
        createdAt: 1700000200000,
        updatedAt: 1700000300000,
        messageCount: 1,
        userMessageCount: 1,
        assistantMessageCount: 0,
        toolCallCount: 0,
        storageBytes: 800,
        sourcePath: src2.path,
      },
      messages: [
        { seq: 0, role: 'user', content: '容量グラフを見やすくする' },
      ],
    };

    db.upsertSourceAndSessions(src1, [b1]);
    db.upsertSourceAndSessions(src2, [b2]);

    // Canonical cross-harness project aggregation
    const projects = db.listProjects();
    expect(projects).toHaveLength(1);
    expect(projects[0].sessionCount).toBe(2);
    expect(projects[0].totalStorageBytes).toBe(1300);
    expect(projects[0].harnesses.sort()).toEqual(['claude', 'cursor']);

    // 3+ char FTS5 trigram search including hyphenated token
    const ftsRes = db.search({ query: 'claude-code' });
    expect(ftsRes.mode).toBe('fts_trigram');
    expect(ftsRes.total).toBe(1);
    expect(ftsRes.hits[0].sessionId).toBe('claude:1');

    // Japanese 3+ char trigram search
    const jpTri = db.search({ query: '履歴検索' });
    expect(jpTri.mode).toBe('fts_trigram');
    expect(jpTri.total).toBe(1);

    // Japanese 2-char short word fallback (matches message in cursor:2 and title in claude:1)
    const jpShort = db.search({ query: '容量' });
    expect(jpShort.mode).toBe('substring_fallback');
    expect(jpShort.total).toBe(2);
    expect(jpShort.hits[0].sessionId).toBe('cursor:2');
    expect(jpShort.hits[0].snippet).toContain('[[MATCH]]容量[[/MATCH]]');
    expect(jpShort.hits[1].sessionId).toBe('claude:1');
    expect(jpShort.hits[1].role).toBe('session');
  });
});
