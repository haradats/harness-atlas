import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SENSITIVE_BASENAMES = new Set([
  'auth.json',
  'auth.json.corrupt',
  '.credentials.json',
  'credentials.json',
  '.env',
  'oauth_creds.json',
  'google_accounts.json',
  'secrets.json',
  'token.json',
  'id_rsa',
  'id_ed25519',
]);

const SENSITIVE_EXTENSIONS = new Set([
  '.key',
  '.pem',
  '.pfx',
  '.p12',
]);

export function isSensitiveFile(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (base.startsWith('.env.') && !base.endsWith('.example') && !base.endsWith('.sample')) {
    return true;
  }
  const ext = path.extname(base);
  if (SENSITIVE_EXTENSIONS.has(ext)) return true;
  return false;
}

function isBusyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|resource busy/i.test(msg);
}

function sleepSync(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // short spin only on rare SQLITE_BUSY fallback
  }
}

/**
 * Safely open an external SQLite database in strict read-only mode.
 * If another running harness holds a write lock (SQLITE_BUSY/LOCKED),
 * retries briefly and then falls back to copying DB (+ WAL/SHM) into a
 * temporary directory, reading read-only from the snapshot, and cleaning up.
 */
export function withReadOnlySqlite<T>(dbPath: string, fn: (db: DatabaseSync) => T): T {
  let lastError: unknown;

  for (let attempt = 0; attempt < 2; attempt++) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      return fn(db);
    } catch (err) {
      lastError = err;
      if (!isBusyError(err)) throw err;
      sleepSync(40 * (attempt + 1));
    } finally {
      try {
        db?.close();
      } catch {
        // ignore close errors
      }
    }
  }

  // Snapshot fallback for locked live WAL databases
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-atlas-ro-'));
  const baseName = path.basename(dbPath);
  const snapshotDbPath = path.join(tmpDir, baseName);

  try {
    fs.copyFileSync(dbPath, snapshotDbPath);
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${dbPath}${suffix}`;
      if (fs.existsSync(sidecar)) {
        try {
          fs.copyFileSync(sidecar, `${snapshotDbPath}${suffix}`);
        } catch {
          // best effort
        }
      }
    }
    const db = new DatabaseSync(snapshotDbPath, { readOnly: true });
    try {
      return fn(db);
    } finally {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  } catch {
    throw lastError;
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
}

export function sqliteTableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table','view') AND name = ? LIMIT 1")
    .get(tableName) as { ok?: number } | undefined;
  return row?.ok === 1;
}

export function sqliteGetColumns(db: DatabaseSync, tableName: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info("${tableName.replaceAll('"', '""')}")`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}
