#!/usr/bin/env node

function assertSupportedNode(): void {
  const [majorRaw, minorRaw] = process.versions.node.split('.');
  const major = Number(majorRaw);
  const minor = Number(minorRaw);
  if (!Number.isFinite(major) || major < 22 || (major === 22 && minor < 5)) {
    console.error(
      `harness-atlas requires Node.js 22.5.0 or newer (built-in node:sqlite). Current version: ${process.versions.node}`,
    );
    process.exit(1);
  }
}

assertSupportedNode();

// Suppress only Node.js v22's ExperimentalWarning for built-in node:sqlite
// before dynamically loading modules that import node:sqlite.
const originalEmitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
  const message = typeof warning === 'string' ? warning : warning?.message ?? '';
  const typeArg =
    typeof args[0] === 'string'
      ? args[0]
      : (args[0] as { type?: string } | undefined)?.type;
  const warningName = typeof warning === 'object' && warning ? warning.name : typeArg;
  if (warningName === 'ExperimentalWarning' && /SQLite/i.test(message)) {
    return;
  }
  return (originalEmitWarning as (...a: unknown[]) => void)(warning, ...args);
}) as typeof process.emitWarning;

await import('./main.js');
