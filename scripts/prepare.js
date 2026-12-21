import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliEntry = path.join(root, 'dist', 'cli', 'index.js');
const webIndex = path.join(root, 'dist', 'web', 'index.html');

if (existsSync(cliEntry) && existsSync(webIndex)) {
  process.exit(0);
}

const result = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
  cwd: root,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

if (result.status !== 0) {
  console.error('harness-atlas prepare: build failed. Install devDependencies and run npm run build.');
  process.exit(result.status ?? 1);
}
