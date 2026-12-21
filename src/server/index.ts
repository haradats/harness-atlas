import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { createAtlasService } from '../core/service.js';
import { createAtlasApp } from './app.js';
import { assertBindHostAllowed, isLoopbackBindHost } from './security.js';

export interface StartServerOptions {
  port?: number;
  host?: string;
  open?: boolean;
  noIndex?: boolean;
  allowCleanup?: boolean;
  allowNonLoopback?: boolean;
  dbPath?: string;
}

function openBrowser(url: string): void {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    // ignore browser launch errors
  }
}

export async function startServer(opts: StartServerOptions = {}): Promise<void> {
  const port = opts.port ?? 4321;
  const host = opts.host ?? '127.0.0.1';
  const allowNonLoopback = Boolean(opts.allowNonLoopback);
  assertBindHostAllowed(host, allowNonLoopback);

  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const webDistDir = path.resolve(thisDir, '../web');

  const service = createAtlasService({
    env: opts.dbPath ? { cacheDbPath: opts.dbPath } : undefined,
  });

  const allowCleanup = Boolean(opts.allowCleanup);
  const { app } = createAtlasApp(service, {
    webDistDir,
    allowCleanup,
    bindHost: host,
    allowNonLoopback,
  });
  const bindLabel = isLoopbackBindHost(host) ? 'loopback only' : `network bind ${host}`;
  const modeLabel = allowCleanup ? 'Cleanup Enabled — OS Recycle Bin Only' : 'Read-Only';

  await new Promise<void>((resolve) => {
    serve(
      {
        fetch: app.fetch,
        port,
        hostname: host,
      },
      (info) => {
        console.log(`harness-atlas running (${modeLabel}, ${bindLabel}) at http://${host}:${info.port}`);
        console.log(`Cache DB: ${service.env.cacheDbPath}`);
        if (opts.open) openBrowser(`http://${host}:${info.port}`);
        resolve();
      },
    );
  });

  if (!opts.noIndex) {
    // Non-blocking background incremental index on startup
    void service
      .reindex({ force: false })
      .then(({ run }) => {
        console.log(
          `[index] scanned=${run.sourcesScanned} indexed=${run.sourcesIndexed} skipped=${run.sourcesSkipped} sessions=${run.sessionsIndexed} (${run.durationMs}ms)`,
        );
      })
      .catch((err) => {
        console.error('[index] background indexing failed:', err);
      });
  }

  const shutdown = () => {
    service.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
