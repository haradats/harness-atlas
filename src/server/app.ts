import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import type { AtlasService } from '../core/service.js';
import type { HarnessId } from '../core/types.js';
import {
  CSRF_HEADER,
  createCsrfToken,
  hostnameFromRequestUrl,
  injectCsrfMeta,
  isAllowedOrigin,
  isAllowedRequestHost,
  isJsonContentType,
  isPathInsideDir,
  isSafeFetchSite,
  parseHostHeader,
  tokensEqual,
  type BindSecurityOptions,
} from './security.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

const VALID_HARNESSES = new Set<HarnessId>([
  'claude',
  'codex',
  'antigravity',
  'gemini-cli',
  'cursor',
  'hermes',
]);

function parseHarnessParam(raw?: string): HarnessId | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim() as HarnessId;
  return VALID_HARNESSES.has(trimmed) ? trimmed : undefined;
}

function parseNumberParam(raw?: string): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

export interface CreateAtlasAppOptions {
  webDistDir?: string;
  allowCleanup?: boolean;
  bindHost?: string;
  allowNonLoopback?: boolean;
  csrfToken?: string;
}

/**
 * Thin Hono HTTP layer delegating all operations to AtlasService.
 */
export function createAtlasApp(
  service: AtlasService,
  opts: CreateAtlasAppOptions = {},
): { app: Hono; csrfToken: string } {
  const app = new Hono();
  const allowCleanup = Boolean(opts.allowCleanup);
  const bindHost = opts.bindHost ?? '127.0.0.1';
  const loopbackOnly = !opts.allowNonLoopback;
  const csrfToken = opts.csrfToken ?? createCsrfToken();
  const bindOpts: BindSecurityOptions = { bindHost, loopbackOnly };

  const statusPayload = () => ({
    ...service.getStatus(),
    allowCleanup,
    csrfToken,
    bindHost,
    loopbackOnly,
  });

  app.use('*', async (c, next) => {
    const headerHost = parseHostHeader(c.req.header('host'));
    const hostname = headerHost ?? hostnameFromRequestUrl(c.req.url);
    if (!isAllowedRequestHost(hostname, bindOpts)) {
      return c.json({ error: 'Rejected request with non-loopback Host header' }, 403);
    }
    await next();
  });

  app.use('/api/*', async (c, next) => {
    if (c.req.method === 'GET' || c.req.method === 'HEAD' || c.req.method === 'OPTIONS') {
      await next();
      return;
    }

    if (!isJsonContentType(c.req.header('content-type'))) {
      return c.json({ error: 'Mutating requests require Content-Type: application/json' }, 415);
    }

    const origin = c.req.header('origin');
    if (origin && !isAllowedOrigin(origin, bindOpts)) {
      return c.json({ error: 'Rejected cross-origin request' }, 403);
    }

    if (!isSafeFetchSite(c.req.header('sec-fetch-site'))) {
      return c.json({ error: 'Rejected cross-site request' }, 403);
    }

    const provided = c.req.header(CSRF_HEADER) ?? '';
    if (!tokensEqual(provided, csrfToken)) {
      return c.json({ error: 'Missing or invalid CSRF token' }, 403);
    }

    await next();
  });

  app.get('/api/status', (c) => c.json(statusPayload()));

  app.get('/api/overview', async (c) => {
    const refresh = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true';
    const overview = await service.getOverview({ refresh, ensureIndexed: false });
    return c.json(overview);
  });

  app.get('/api/retention', (c) => c.json(service.getRetentionReport(7)));

  app.get('/api/projects', (c) => {
    const sortRaw = c.req.query('sort');
    const sort =
      sortRaw === 'size' || sortRaw === 'sessions' || sortRaw === 'name'
        ? sortRaw
        : 'updated';
    const projects = service.listProjects({ sort, q: c.req.query('q') });
    return c.json({ total: projects.length, projects });
  });

  app.get('/api/projects/detail', (c) => {
    const key = c.req.query('key');
    if (!key) return c.json({ error: 'Missing query parameter: key' }, 400);
    const detail = service.getProjectDetail(key);
    if (!detail) return c.json({ error: 'Project not found' }, 404);
    return c.json(detail);
  });

  app.get('/api/sessions', (c) => {
    const harnessParam = c.req.query('harness');
    const harnesses = harnessParam
      ? harnessParam
          .split(',')
          .map((h) => parseHarnessParam(h))
          .filter((h): h is HarnessId => Boolean(h))
      : undefined;

    const sortRaw = c.req.query('sort');
    const sort =
      sortRaw === 'created' || sortRaw === 'size' || sortRaw === 'messages' || sortRaw === 'expires'
        ? sortRaw
        : 'updated';
    const orderParam = c.req.query('order');
    const order = orderParam === 'asc' ? 'asc' : orderParam === 'desc' ? 'desc' : undefined;
    const expiringOnly = c.req.query('expiring') === '1' || c.req.query('expiring') === 'true';

    return c.json(
      service.listSessions({
        harness: harnesses && harnesses.length > 0 ? harnesses : undefined,
        projectKey: c.req.query('projectKey') || undefined,
        project: c.req.query('project') || undefined,
        q: c.req.query('q') || undefined,
        from: parseNumberParam(c.req.query('from')),
        to: parseNumberParam(c.req.query('to')),
        expiringOnly,
        sort: expiringOnly && !sortRaw ? 'expires' : sort,
        order: order ?? (expiringOnly ? 'asc' : 'desc'),
        limit: parseNumberParam(c.req.query('limit')) ?? 50,
        offset: parseNumberParam(c.req.query('offset')) ?? 0,
      }),
    );
  });

  app.get('/api/sessions/detail', (c) => {
    const id = c.req.query('id');
    if (!id) return c.json({ error: 'Missing query parameter: id' }, 400);
    const detail = service.getSessionDetail(id, {
      includeSystem: c.req.query('includeSystem') !== '0',
      includeTools: c.req.query('includeTools') !== '0',
    });
    if (!detail) return c.json({ error: 'Session not found' }, 404);
    return c.json(detail);
  });

  // Registered before /api/sessions/:id so "export" is not matched as an id
  app.get('/api/sessions/export', (c) => {
    const id = c.req.query('id');
    if (!id) return c.json({ error: 'Missing query parameter: id' }, 400);
    const rendered = service.renderSessionExport(id, {
      includeThinking: c.req.query('thinking') !== '0',
      includeTools: c.req.query('tools') !== '0',
    });
    if (!rendered) return c.json({ error: 'Session not found' }, 404);
    return new Response(rendered.markdown, {
      status: 200,
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(rendered.filename)}`,
      },
    });
  });

  app.get('/api/sessions/:id', (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const detail = service.getSessionDetail(id, {
      includeSystem: c.req.query('includeSystem') !== '0',
      includeTools: c.req.query('includeTools') !== '0',
    });
    if (!detail) return c.json({ error: 'Session not found' }, 404);
    return c.json(detail);
  });

  app.get('/api/search', (c) => {
    return c.json(
      service.search({
        query: c.req.query('q') ?? '',
        harness: parseHarnessParam(c.req.query('harness')),
        role: c.req.query('role') || undefined,
        projectKey: c.req.query('projectKey') || undefined,
        from: parseNumberParam(c.req.query('from')),
        to: parseNumberParam(c.req.query('to')),
        limit: parseNumberParam(c.req.query('limit')) ?? 40,
        offset: parseNumberParam(c.req.query('offset')) ?? 0,
      }),
    );
  });

  app.get('/api/disk', async (c) => {
    const refresh = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true';
    return c.json(await service.getDiskReport({ refresh }));
  });

  app.post('/api/reindex', async (c) => {
    let force = c.req.query('force') === '1' || c.req.query('force') === 'true';
    try {
      const body = await c.req.json<{ force?: boolean }>();
      if (body && typeof body.force === 'boolean') force = body.force;
    } catch {
      // empty body is fine
    }
    const result = await service.reindex({ force });
    return c.json({
      ...result,
      status: { ...result.status, allowCleanup, csrfToken, bindHost, loopbackOnly },
    });
  });

  // Guided Safe Cleanup & Markdown Export
  app.get('/api/cleanup/candidates', (c) => c.json(service.getCleanupCandidates()));

  app.get('/api/cleanup/history', (c) => c.json({ history: service.listCleanupHistory(50) }));

  app.post('/api/cleanup/plan', async (c) => {
    const body = await c.req.json<{ candidateIds?: string[] }>().catch(() => ({ candidateIds: [] }));
    const candidateIds = Array.isArray(body.candidateIds) ? body.candidateIds : [];
    return c.json(service.planCleanup(candidateIds));
  });

  app.post('/api/cleanup/execute', async (c) => {
    if (!allowCleanup) {
      return c.json(
        {
          error:
            'Cleanup is disabled in Read-Only mode. Start with --allow-cleanup (or choose [c] in hatlas) to enable OS Recycle Bin cleanup.',
        },
        403,
      );
    }
    const body = await c.req
      .json<{ candidateIds?: string[]; exportSessionsFirst?: boolean; exportDir?: string }>()
      .catch(() => ({ candidateIds: [] as string[], exportSessionsFirst: undefined, exportDir: undefined }));
    const candidateIds = Array.isArray(body.candidateIds) ? body.candidateIds : [];
    if (candidateIds.length === 0) {
      return c.json({ error: 'No cleanup candidates selected' }, 400);
    }
    const result = await service.executeCleanup({
      candidateIds,
      exportSessionsFirst: body.exportSessionsFirst !== false,
      exportDir: typeof body.exportDir === 'string' && body.exportDir.trim() ? body.exportDir.trim() : undefined,
    });
    return c.json(result);
  });

  app.post('/api/export/markdown', async (c) => {
    const body = await c.req
      .json<{ sessionIds?: string[]; outDir?: string; includeThinking?: boolean; includeTools?: boolean }>()
      .catch(() => ({ sessionIds: [] as string[], outDir: undefined, includeThinking: true, includeTools: true }));
    const sessionIds = Array.isArray(body.sessionIds) ? body.sessionIds : [];
    return c.json(
      service.exportSessions(sessionIds, {
        outDir: body.outDir,
        includeThinking: body.includeThinking !== false,
        includeTools: body.includeTools !== false,
      }),
    );
  });

  // Static Web UI serving with SPA fallback
  const webDistDir = opts.webDistDir ? path.resolve(opts.webDistDir) : undefined;
  if (webDistDir && fs.existsSync(webDistDir)) {
    app.get('*', (c) => {
      const reqPath = c.req.path;
      if (reqPath.startsWith('/api/')) {
        return c.json({ error: 'Not found' }, 404);
      }

      const safeRel = path.normalize(reqPath).replace(/^(\.\.(\/|\\|$))+/, '').replace(/^[/\\]+/, '');
      const candidate = safeRel ? path.join(webDistDir, safeRel) : path.join(webDistDir, 'index.html');
      const resolved = path.resolve(candidate);

      if (isPathInsideDir(webDistDir, resolved) && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        const ext = path.extname(resolved).toLowerCase();
        const mime = MIME_TYPES[ext] ?? 'application/octet-stream';
        if (ext === '.html') {
          const html = injectCsrfMeta(fs.readFileSync(resolved, 'utf8'), csrfToken);
          return new Response(html, {
            status: 200,
            headers: { 'Content-Type': mime },
          });
        }
        return new Response(fs.readFileSync(resolved), {
          status: 200,
          headers: { 'Content-Type': mime },
        });
      }

      const indexHtml = path.join(webDistDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        const html = injectCsrfMeta(fs.readFileSync(indexHtml, 'utf8'), csrfToken);
        return new Response(html, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      return c.text('harness-atlas Web UI not built. Run npm run build.', 404);
    });
  } else {
    app.get('/', (c) =>
      c.text('harness-atlas API is running. Build Web UI with "npm run build:web".', 200),
    );
  }

  return { app, csrfToken };
}
