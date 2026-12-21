import crypto from 'node:crypto';
import path from 'node:path';

export const CSRF_HEADER = 'x-harness-atlas-token';

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1']);

export interface BindSecurityOptions {
  bindHost: string;
  loopbackOnly: boolean;
}

export function createCsrfToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function tokensEqual(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function normalizeHostname(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\[|\]$/g, '');
}

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(normalizeHostname(hostname));
}

export function isLoopbackBindHost(host: string): boolean {
  return isLoopbackHostname(host);
}

export function assertBindHostAllowed(host: string, allowNonLoopback: boolean): void {
  if (isLoopbackBindHost(host)) return;
  if (allowNonLoopback) return;
  throw new Error(
    `Refusing to bind to non-loopback host "${host}". Pass --allow-non-loopback only if you intend to expose harness histories on the network.`,
  );
}

/**
 * Parse a Host header into a hostname (no port). Supports IPv6 literals.
 */
export function parseHostHeader(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const host = raw.trim();
  if (!host) return undefined;

  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end <= 1) return undefined;
    const hostname = host.slice(1, end);
    const rest = host.slice(end + 1);
    if (rest && !/^:\d+$/.test(rest)) return undefined;
    return hostname;
  }

  const colonCount = [...host].filter((ch) => ch === ':').length;
  if (colonCount === 0) return host;
  if (colonCount === 1) {
    const [hostname, port] = host.split(':');
    if (!hostname || (port !== undefined && port !== '' && !/^\d+$/.test(port))) return undefined;
    return hostname;
  }
  // Bare IPv6 without brackets
  return host;
}

export function hostnameFromRequestUrl(url: string): string | undefined {
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}

export function isAllowedRequestHost(
  hostname: string | undefined,
  opts: BindSecurityOptions,
): boolean {
  if (!hostname) return false;
  if (isLoopbackHostname(hostname)) return true;
  if (opts.loopbackOnly) return false;
  const bind = normalizeHostname(opts.bindHost);
  if (bind === '0.0.0.0' || bind === '::') return true;
  return normalizeHostname(hostname) === bind;
}

export function isAllowedOrigin(origin: string, opts: BindSecurityOptions): boolean {
  if (!origin || origin === 'null') return false;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    return isAllowedRequestHost(url.hostname, opts);
  } catch {
    return false;
  }
}

export function isJsonContentType(raw: string | undefined): boolean {
  if (!raw) return false;
  const mime = raw.split(';')[0]?.trim().toLowerCase();
  return mime === 'application/json';
}

export function isSafeFetchSite(raw: string | undefined): boolean {
  if (!raw) return true;
  const value = raw.trim().toLowerCase();
  return value === 'same-origin' || value === 'none' || value === 'same-site';
}

export function isPathInsideDir(rootDir: string, candidate: string): boolean {
  const root = path.resolve(rootDir);
  const resolved = path.resolve(candidate);
  const rel = path.relative(root, resolved);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

export function injectCsrfMeta(html: string, token: string): string {
  const meta = `<meta name="harness-atlas-csrf" content="${token}" />`;
  if (html.includes('name="harness-atlas-csrf"')) {
    return html.replace(/<meta\s+name="harness-atlas-csrf"\s+content="[^"]*"\s*\/?>/i, meta);
  }
  if (html.includes('</head>')) return html.replace('</head>', `    ${meta}\n  </head>`);
  return `${meta}${html}`;
}
