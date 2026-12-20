import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AntigravityAdapter } from '../src/adapters/antigravity.js';
import { ClaudeAdapter } from '../src/adapters/claude.js';
import { CodexAdapter } from '../src/adapters/codex.js';
import { CursorAdapter } from '../src/adapters/cursor.js';
import { GeminiCliAdapter } from '../src/adapters/gemini-cli.js';
import { HermesAdapter } from '../src/adapters/hermes.js';
import type { PathEnv } from '../src/core/paths.js';
import type { AdapterWarning } from '../src/core/types.js';

function makeTempEnv(): { root: string; env: PathEnv } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hatlas-adapters-'));
  const homeDir = path.join(root, 'home');
  const appDataDir = path.join(root, 'appdata');
  const localAppDataDir = path.join(root, 'localappdata');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(appDataDir, { recursive: true });
  fs.mkdirSync(localAppDataDir, { recursive: true });
  return {
    root,
    env: {
      homeDir,
      appDataDir,
      localAppDataDir,
      cacheDbPath: path.join(root, 'cache', 'index.sqlite'),
      platform: 'win32',
    },
  };
}

describe('Harness adapters', () => {
  let root: string;
  let env: PathEnv;
  let warnings: AdapterWarning[];

  beforeEach(() => {
    const tmp = makeTempEnv();
    root = tmp.root;
    env = tmp.env;
    warnings = [];
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('parses Claude Code JSONL with tool pairing, thinking, and malformed line tolerance', async () => {
    const projDir = path.join(env.homeDir, '.claude', 'projects', 'C--Work-demo');
    fs.mkdirSync(projDir, { recursive: true });
    const file = path.join(projDir, 'sess-claude-1.jsonl');
    const lines = [
      JSON.stringify({ type: 'ai-title', aiTitle: 'ディスク容量調査', sessionId: 'sess-claude-1' }),
      'not valid json {{{',
      JSON.stringify({
        type: 'user',
        sessionId: 'sess-claude-1',
        cwd: 'C:\\Work\\demo',
        gitBranch: 'main',
        timestamp: '2026-10-01T10:00:00Z',
        message: { role: 'user', content: 'ログの容量を確認してください' },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-claude-1',
        cwd: 'C:\\Work\\demo',
        timestamp: '2026-10-01T10:00:05Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4',
          usage: { input_tokens: 120, output_tokens: 80 },
          content: [
            { type: 'thinking', thinking: 'Checking disk usage carefully' },
            { type: 'text', text: '確認します。' },
            { type: 'tool_use', id: 'tu-1', name: 'bash', input: { cmd: 'du -sh' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        sessionId: 'sess-claude-1',
        timestamp: '2026-10-01T10:00:06Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: '42M\tlogs' }],
        },
      }),
    ];
    fs.writeFileSync(file, lines.join('\n'), 'utf8');

    const adapter = new ClaudeAdapter();
    expect(adapter.detect(env).detected).toBe(true);
    const sources = await adapter.scanSources(env, warnings);
    expect(sources).toHaveLength(1);
    const bundles = await adapter.parseSource(sources[0], env, warnings);
    expect(bundles).toHaveLength(1);

    const b = bundles[0];
    expect(b.session.title).toBe('ディスク容量調査');
    expect(b.session.projectKey).toBe('c:/work/demo');
    expect(b.session.gitBranch).toBe('main');
    expect(b.session.resumeCommand).toBe('claude --resume sess-claude-1');
    expect(b.session.inputTokens).toBe(120);
    expect(b.session.outputTokens).toBe(80);
    expect(b.messages).toHaveLength(2);
    expect(b.messages[1].thinking).toContain('Checking disk usage');
    expect(b.messages[1].toolCalls?.[0].name).toBe('bash');
    expect(b.messages[1].toolCalls?.[0].output).toContain('42M');
    expect(b.session.expiresAt).toBe(b.session.updatedAt + 30 * 86_400_000);
    expect(adapter.getRetentionPolicy(env).mode).toBe('auto_prune');
    expect(adapter.getRetentionPolicy(env).days).toBe(30);
    expect(warnings.some((w) => w.code === 'MALFORMED_LINE')).toBe(true);

    // Custom cleanupPeriodDays from ~/.claude/settings.json
    fs.writeFileSync(
      path.join(env.homeDir, '.claude', 'settings.json'),
      JSON.stringify({ cleanupPeriodDays: 90 }),
      'utf8',
    );
    const customPolicy = adapter.getRetentionPolicy(env);
    expect(customPolicy.source).toBe('settings');
    expect(customPolicy.days).toBe(90);
    const customBundles = await adapter.parseSource(sources[0], env, warnings);
    expect(customBundles[0].session.expiresAt).toBe(customBundles[0].session.updatedAt + 90 * 86_400_000);
  });

  it('handles Codex empty state_5.sqlite and rollout JSONL threads', async () => {
    const codexRoot = path.join(env.homeDir, '.codex');
    fs.mkdirSync(codexRoot, { recursive: true });
    const dbPath = path.join(codexRoot, 'state_5.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER,
        cwd TEXT, title TEXT, name TEXT, preview TEXT, first_user_message TEXT,
        model TEXT, tokens_used INTEGER, git_branch TEXT, archived INTEGER
      );
    `);

    const adapter = new CodexAdapter();
    // Empty DB check
    db.close();
    let sources = await adapter.scanSources(env);
    expect(sources).toHaveLength(1);
    expect(await adapter.parseSource(sources[0], env, warnings)).toHaveLength(0);

    // Populate with a thread + rollout file
    const sessDir = path.join(codexRoot, 'sessions', '2026');
    fs.mkdirSync(sessDir, { recursive: true });
    const rolloutPath = path.join(sessDir, 'rollout-abc.jsonl');
    fs.writeFileSync(
      rolloutPath,
      [
        JSON.stringify({ type: 'session_meta', timestamp: '2026-11-01T00:00:00Z', payload: { id: 'codex-1', cwd: 'C:\\Work\\demo' } }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-11-01T00:00:02Z', payload: { type: 'message', role: 'user', content: [{ text: 'Codexでリファクタ' }] } }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-11-01T00:00:05Z', payload: { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{"cmd":"ls"}' } }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-11-01T00:00:06Z', payload: { type: 'function_call_output', call_id: 'c1', output: 'file1.ts' } }),
      ].join('\n'),
      'utf8',
    );

    const db2 = new DatabaseSync(dbPath);
    db2.prepare(
      'INSERT INTO threads (id, rollout_path, created_at, updated_at, cwd, title, model, tokens_used, archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('codex-1', rolloutPath, 1793491200, 1793491210, 'C:\\Work\\demo', 'Codex Refactor', 'o4-mini', 500, 0);
    db2.close();

    sources = await adapter.scanSources(env);
    const stateSrc = sources.find((s) => s.kind === 'sqlite_db')!;
    const bundles = await adapter.parseSource(stateSrc, env, warnings);
    expect(bundles).toHaveLength(1);
    expect(bundles[0].session.projectKey).toBe('c:/work/demo');
    expect(bundles[0].session.resumeCommand).toBe('codex resume codex-1');
    expect(bundles[0].messages[1].toolCalls?.[0].output).toBe('file1.ts');
    const codexRet = adapter.getRetentionPolicy(env);
    expect(codexRet.mode).toBe('unlimited');
    expect(codexRet.cleanupCommand).toContain('codex delete');
  });

  it('parses Antigravity Desktop summary DB + transcript and strips USER_REQUEST tags', async () => {
    const agyDir = path.join(env.homeDir, '.gemini', 'antigravity');
    const logsDir = path.join(agyDir, 'brain', 'conv-1', '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const db = new DatabaseSync(path.join(agyDir, 'conversation_summaries.db'));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT, title TEXT, preview TEXT, step_count INTEGER,
        last_modified_time TEXT, workspace_uris TEXT, status TEXT, source TEXT,
        project_id TEXT, parent_conversation_id TEXT
      );
    `);
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'conv-1',
      'AGY計画レビュー',
      '検索機能の設計',
      2,
      '2026-12-01T12:00:00Z',
      '["file:///c%3A/Work/demo"]',
      'IDLE',
      'desktop',
      '',
      '',
    );
    db.close();

    fs.writeFileSync(
      path.join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: '2026-12-01T11:59:00Z',
          content: '<USER_REQUEST>\n検索機能を設計してください\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          created_at: '2026-12-01T11:59:10Z',
          model: 'gemini-pro',
          input_tokens: 300,
          output_tokens: 150,
          thinking: 'Design FTS5 trigram',
          content: 'SQLite FTS5 を使います。',
        }),
      ].join('\n'),
      'utf8',
    );

    const adapter = new AntigravityAdapter();
    const sources = await adapter.scanSources(env);
    expect(sources).toHaveLength(1);
    const bundles = await adapter.parseSource(sources[0], env, warnings);
    expect(bundles).toHaveLength(1);
    expect(bundles[0].session.projectKey).toBe('c:/work/demo');
    expect(bundles[0].session.variant).toBe('desktop');
    expect(bundles[0].messages[0].content).toBe('検索機能を設計してください');
    expect(bundles[0].messages[1].thinking).toBe('Design FTS5 trigram');
  });

  it('replays Gemini CLI 2026 $set JSONL patch logs and legacy JSON', async () => {
    const slugDir = path.join(env.homeDir, '.gemini', 'tmp', 'demo');
    const chatsDir = path.join(slugDir, 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.writeFileSync(path.join(slugDir, '.project_root'), 'C:\\Work\\demo', 'utf8');

    fs.writeFileSync(
      path.join(chatsDir, 'session-2026-12-01.jsonl'),
      [
        JSON.stringify({ sessionId: 'gem-1', startTime: '2026-12-01T01:00:00Z', lastUpdated: '2026-12-01T01:00:00Z', kind: 'chat' }),
        JSON.stringify({
          $set: {
            lastUpdated: '2026-12-01T01:01:00Z',
            messages: [
              { id: 'm1', type: 'user', content: 'Geminiテスト質問' },
              { id: 'm2', type: 'gemini', model: 'gemini-2.5-pro', content: '初期回答' },
            ],
          },
        }),
        JSON.stringify({
          $set: {
            lastUpdated: '2026-12-01T01:02:00Z',
            messages: [{ id: 'm2', type: 'gemini', model: 'gemini-2.5-pro', content: '更新後回答', tokens: { input: 50, output: 20 } }],
          },
        }),
      ].join('\n'),
      'utf8',
    );

    const adapter = new GeminiCliAdapter();
    const sources = await adapter.scanSources(env, warnings);
    expect(sources).toHaveLength(1);
    const bundles = await adapter.parseSource(sources[0], env, warnings);
    expect(bundles).toHaveLength(1);
    expect(bundles[0].session.projectKey).toBe('c:/work/demo');
    expect(bundles[0].messages).toHaveLength(2);
    expect(bundles[0].messages[1].content).toBe('更新後回答');
    expect(bundles[0].session.inputTokens).toBe(50);
    // Default 30d retention
    expect(adapter.getRetentionPolicy(env).mode).toBe('auto_prune');
    expect(adapter.getRetentionPolicy(env).days).toBe(30);
    expect(bundles[0].session.expiresAt).toBe(bundles[0].session.updatedAt + 30 * 86_400_000);

    // Custom settings.json: enabled with maxAge 14d & maxCount 25
    const settingsPath = path.join(env.homeDir, '.gemini', 'settings.json');
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ general: { sessionRetention: { enabled: true, maxAge: '14d', maxCount: 25 } } }),
      'utf8',
    );
    const customRet = adapter.getRetentionPolicy(env);
    expect(customRet.mode).toBe('auto_prune');
    expect(customRet.source).toBe('settings');
    expect(customRet.days).toBe(14);
    expect(customRet.maxCount).toBe(25);
    const customBundles = await adapter.parseSource(sources[0], env, warnings);
    expect(customBundles[0].session.expiresAt).toBe(customBundles[0].session.updatedAt + 14 * 86_400_000);

    // Disabled auto-prune in settings.json
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ general: { sessionRetention: { enabled: false } } }),
      'utf8',
    );
    expect(adapter.getRetentionPolicy(env).mode).toBe('unlimited');
    const keptBundles = await adapter.parseSource(sources[0], env, warnings);
    expect(keptBundles[0].session.expiresAt).toBeUndefined();
  });

  it('parses Cursor state.vscdb with BLOB values and workspace.json mapping', async () => {
    const wsDir = path.join(env.appDataDir, 'Cursor', 'User', 'workspaceStorage', 'ws-1');
    const gsDir = path.join(env.appDataDir, 'Cursor', 'User', 'globalStorage');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(gsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'workspace.json'), JSON.stringify({ folder: 'file:///c%3A/Work/demo' }), 'utf8');

    const db = new DatabaseSync(path.join(gsDir, 'state.vscdb'));
    db.exec(`
      CREATE TABLE cursorDiskKV (key TEXT UNIQUE, value BLOB);
      CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, workspaceId TEXT, createdAt INTEGER, lastUpdatedAt INTEGER, isArchived INTEGER);
    `);
    db.prepare('INSERT INTO composerHeaders VALUES (?, ?, ?, ?, ?)').run('comp-1', 'ws-1', 1790000000000, 1790000100000, 0);
    db.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)').run(
      'composerData:comp-1',
      Buffer.from(JSON.stringify({ composerId: 'comp-1', name: 'Cursor質問', fullConversationHeadersOnly: [{ bubbleId: 'b1' }, { bubbleId: 'b2' }] })),
    );
    db.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)').run(
      'bubbleId:comp-1:b1',
      Buffer.from(JSON.stringify({ type: 1, text: 'UIを改善したい', createdAt: 1790000000000 })),
    );
    db.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)').run(
      'bubbleId:comp-1:b2',
      Buffer.from(JSON.stringify({ type: 2, text: 'Tailwindで整えましょう', createdAt: 1790000050000 })),
    );
    db.close();

    const adapter = new CursorAdapter();
    const sources = await adapter.scanSources(env);
    expect(sources).toHaveLength(1);
    const bundles = await adapter.parseSource(sources[0], env, warnings);
    expect(bundles).toHaveLength(1);
    expect(bundles[0].session.projectKey).toBe('c:/work/demo');
    expect(bundles[0].messages).toHaveLength(2);
    expect(bundles[0].messages[0].role).toBe('user');
    expect(bundles[0].messages[1].content).toBe('Tailwindで整えましょう');
  });

  it('parses Hermes state.db sessions and messages with tool pairing', async () => {
    const hDir = path.join(env.localAppDataDir, 'hermes');
    fs.mkdirSync(hDir, { recursive: true });
    const db = new DatabaseSync(path.join(hDir, 'state.db'));
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT, display_name TEXT, title TEXT, model TEXT,
        started_at REAL, ended_at REAL, last_activity_at REAL, cwd TEXT, git_branch TEXT,
        git_repo_root TEXT, input_tokens INTEGER, output_tokens INTEGER,
        estimated_cost_usd REAL, actual_cost_usd REAL, archived INTEGER
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT,
        tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL,
        token_count INTEGER, reasoning TEXT, reasoning_content TEXT, display_order INTEGER
      );
    `);
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'herm-1', 'desktop', 'Hermes', 'Hermes調査', 'gpt-4.1', 1790000000, 1790000200, 1790000200,
      'C:\\Work\\demo', 'main', 'C:\\Work\\demo', 200, 100, 0.012, null, 0,
    );
    db.prepare('INSERT INTO messages (session_id, role, content, timestamp, display_order) VALUES (?, ?, ?, ?, ?)').run(
      'herm-1', 'user', 'Hermesの容量を確認', 1790000010, 1,
    );
    db.prepare('INSERT INTO messages (session_id, role, content, tool_calls, reasoning_content, timestamp, display_order) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'herm-1', 'assistant', '調べます。', JSON.stringify([{ id: 'tc1', function: { name: 'du', arguments: '{"path":"."}' } }]), 'Check size', 1790000020, 2,
    );
    db.prepare('INSERT INTO messages (session_id, role, content, tool_call_id, timestamp, display_order) VALUES (?, ?, ?, ?, ?, ?)').run(
      'herm-1', 'tool', '15MB', 'tc1', 1790000021, 3,
    );
    db.close();

    const adapter = new HermesAdapter();
    const sources = await adapter.scanSources(env);
    const bundles = await adapter.parseSource(sources[0], env, warnings);
    expect(bundles).toHaveLength(1);
    expect(bundles[0].session.projectKey).toBe('c:/work/demo');
    expect(bundles[0].session.estimatedCostUsd).toBe(0.012);
    expect(bundles[0].messages).toHaveLength(2);
    expect(bundles[0].messages[1].toolCalls?.[0].output).toBe('15MB');
  });
});
