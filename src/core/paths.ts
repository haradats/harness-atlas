import os from 'node:os';
import path from 'node:path';

export interface PathEnv {
  homeDir: string;
  appDataDir: string;
  localAppDataDir: string;
  cacheDbPath: string;
  platform: NodeJS.Platform;
  /** Claude Code config root (`CLAUDE_CONFIG_DIR` or `<home>/.claude`). */
  claudeConfigDir?: string;
  /** Codex CLI home (`CODEX_HOME` or `<home>/.codex`). */
  codexHome?: string;
}

export function claudeConfigRoot(env: PathEnv): string {
  return env.claudeConfigDir ?? path.join(env.homeDir, '.claude');
}

export function codexHomeRoot(env: PathEnv): string {
  return env.codexHome ?? path.join(env.homeDir, '.codex');
}

function resolveHarnessRoot(
  override: string | undefined,
  envValue: string | undefined,
  fallback: string,
  honorProcessEnv: boolean,
): string {
  if (override && override.trim()) return path.resolve(override.trim());
  if (honorProcessEnv && envValue && envValue.trim()) return path.resolve(envValue.trim());
  return fallback;
}

export function resolvePathEnv(overrides: Partial<PathEnv> = {}): PathEnv {
  const platform = overrides.platform ?? process.platform;
  const homeDir =
    overrides.homeDir ??
    process.env.HARNESS_ATLAS_HOME ??
    os.homedir();

  const appDataDir =
    overrides.appDataDir ??
    process.env.APPDATA ??
    (platform === 'darwin'
      ? path.join(homeDir, 'Library', 'Application Support')
      : path.join(homeDir, '.config'));

  const localAppDataDir =
    overrides.localAppDataDir ??
    process.env.LOCALAPPDATA ??
    (platform === 'darwin'
      ? path.join(homeDir, 'Library', 'Caches')
      : path.join(homeDir, '.local', 'share'));

  const defaultCacheDir =
    platform === 'win32'
      ? path.join(localAppDataDir, 'harness-atlas')
      : platform === 'darwin'
        ? path.join(homeDir, 'Library', 'Caches', 'harness-atlas')
        : path.join(process.env.XDG_CACHE_HOME ?? path.join(homeDir, '.cache'), 'harness-atlas');

  const cacheDbPath =
    overrides.cacheDbPath ??
    process.env.HARNESS_ATLAS_DB ??
    path.join(defaultCacheDir, 'index.sqlite');

  // Tests pass homeDir explicitly; demo isolation uses HARNESS_ATLAS_HOME.
  // Honor CLAUDE_CONFIG_DIR / CODEX_HOME only for a real user home.
  const honorHarnessEnv =
    overrides.homeDir === undefined && !process.env.HARNESS_ATLAS_HOME;

  const claudeConfigDir = resolveHarnessRoot(
    overrides.claudeConfigDir,
    process.env.CLAUDE_CONFIG_DIR,
    path.join(homeDir, '.claude'),
    honorHarnessEnv,
  );
  const codexHome = resolveHarnessRoot(
    overrides.codexHome,
    process.env.CODEX_HOME,
    path.join(homeDir, '.codex'),
    honorHarnessEnv,
  );

  return {
    homeDir,
    appDataDir,
    localAppDataDir,
    cacheDbPath,
    platform,
    claudeConfigDir,
    codexHome,
  };
}

export interface ProjectIdentity {
  projectKey: string;
  projectPath: string;
  projectName: string;
}

function decodeFileUri(raw: string): string {
  if (!raw.toLowerCase().startsWith('file://')) return raw;
  try {
    const url = new URL(raw);
    let p = decodeURIComponent(url.pathname);
    // file:///c%3A/Users/... -> c:/Users/...
    if (/^\/[a-zA-Z]:/.test(p)) {
      p = p.slice(1);
    }
    if (url.hostname && url.hostname.toLowerCase() !== 'localhost') {
      p = `//${url.hostname}${p}`;
    }
    return p;
  } catch {
    let p = raw.replace(/^file:\/\//i, '');
    try {
      p = decodeURIComponent(p);
    } catch {
      // keep raw
    }
    if (/^\/[a-zA-Z]:/.test(p)) p = p.slice(1);
    return p;
  }
}

/**
 * Decode common encoded folder slugs produced by Claude Code or Cursor
 * ONLY when a real filesystem path (`cwd`, `.project_root`, `workspace.json`) is unavailable.
 */
export function decodeEncodedProjectSlug(slug: string): string | undefined {
  const trimmed = slug.trim();
  if (!trimmed || trimmed === 'empty-window') return undefined;

  // WSL Cursor slug: wsl-localhost-Ubuntu-home-alice-projects-foo
  const wslMatch = trimmed.match(/^wsl-localhost-([^-]+)-(.+)$/i);
  if (wslMatch) {
    return `wsl://${wslMatch[1]}/${wslMatch[2].replace(/-/g, '/')}`;
  }

  // Claude Windows slug: C--Users-alice-dev-my-sample-app
  const claudeWin = trimmed.match(/^([a-zA-Z])--(.+)$/);
  if (claudeWin) {
    return `${claudeWin[1].toUpperCase()}:/${claudeWin[2]}`;
  }

  // Cursor Windows slug: c-Users-alice-dev-my-sample-app
  const cursorWin = trimmed.match(/^([a-zA-Z])-([A-Za-z0-9_.].+)$/);
  if (cursorWin) {
    return `${cursorWin[1].toUpperCase()}:/${cursorWin[2]}`;
  }

  return trimmed;
}

/**
 * Normalize a path/URI into a canonical project key so sessions across
 * Claude, Codex, Antigravity, Gemini CLI, Cursor, and Hermes merge cleanly.
 */
export function normalizeProjectIdentity(
  rawPath?: string,
  platform: NodeJS.Platform = process.platform,
): ProjectIdentity | undefined {
  if (!rawPath) return undefined;
  let cleaned = rawPath.trim();
  if (!cleaned) return undefined;

  // Handle JSON array strings occasionally passed by callers
  if (cleaned.startsWith('[')) {
    try {
      const parsed = JSON.parse(cleaned);
      if (Array.isArray(parsed) && typeof parsed[0] === 'string') {
        cleaned = parsed[0].trim();
      }
    } catch {
      // ignore
    }
  }

  if (!cleaned) return undefined;
  cleaned = decodeFileUri(cleaned);
  cleaned = cleaned.replace(/\\/g, '/');

  // Remove extended-length Windows prefix //?/C:/...
  cleaned = cleaned.replace(/^\/\/\?\//, '');

  // Collapse duplicate slashes except scheme:// or leading UNC //
  if (/^[a-zA-Z]+:\/\//.test(cleaned)) {
    const [scheme, rest] = cleaned.split('://');
    cleaned = `${scheme}://${rest.replace(/\/+/g, '/')}`;
  } else if (cleaned.startsWith('//')) {
    cleaned = `//${cleaned.slice(2).replace(/\/+/g, '/')}`;
  } else {
    cleaned = cleaned.replace(/\/+/g, '/');
  }

  // Strip trailing slashes (preserve root like "C:/" or "/")
  while (
    cleaned.length > 1 &&
    cleaned.endsWith('/') &&
    !/^[a-zA-Z]:\/$/.test(cleaned)
  ) {
    cleaned = cleaned.slice(0, -1);
  }

  if (!cleaned) return undefined;

  const isWinPath = /^[a-zA-Z]:(\/|$)/.test(cleaned);
  const projectKey =
    isWinPath || platform === 'win32'
      ? cleaned.toLowerCase()
      : cleaned;

  const displayParts = cleaned.split('/').filter(Boolean);
  const lastSegment = displayParts[displayParts.length - 1];
  const projectName = lastSegment && !/^[a-zA-Z]:$/.test(lastSegment)
    ? lastSegment
    : cleaned;

  return {
    projectKey,
    projectPath: cleaned,
    projectName,
  };
}

/**
 * Fallback identity when only an encoded harness directory slug is available.
 * Produces a stable key that still tries to match Windows path prefixes gracefully.
 */
export function projectIdentityFromSlug(
  slug: string,
  platform: NodeJS.Platform = process.platform,
): ProjectIdentity | undefined {
  const trimmed = slug.trim();
  if (!trimmed || trimmed === 'empty-window') return undefined;

  const decoded = decodeEncodedProjectSlug(trimmed);
  if (!decoded) return undefined;

  // For slugs with ambiguous hyphens (e.g. my-sample-app), keep slug-keyed
  // canonical key prefixed with `slug:` unless it's a real path.
  const normKey = `slug:${decoded.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  return {
    projectKey: platform === 'win32' ? normKey.toLowerCase() : normKey,
    projectPath: decoded,
    projectName: trimmed.replace(/^[a-zA-Z]-+/, '').split('-').slice(-3).join('-') || trimmed,
  };
}
