#!/usr/bin/env node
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
