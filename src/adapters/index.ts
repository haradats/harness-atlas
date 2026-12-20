import { AntigravityAdapter } from './antigravity.js';
import type { HarnessAdapter } from './base.js';
import { ClaudeAdapter } from './claude.js';
import { CodexAdapter } from './codex.js';
import { CursorAdapter } from './cursor.js';
import { GeminiCliAdapter } from './gemini-cli.js';
import { HermesAdapter } from './hermes.js';

export function createDefaultAdapters(): HarnessAdapter[] {
  return [
    new ClaudeAdapter(),
    new CodexAdapter(),
    new AntigravityAdapter(),
    new GeminiCliAdapter(),
    new CursorAdapter(),
    new HermesAdapter(),
  ];
}

export type { HarnessAdapter } from './base.js';
