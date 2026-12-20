import type { HarnessAdapter } from '../adapters/base.js';
import type { AtlasIndexDb } from './index-db.js';
import type { PathEnv } from './paths.js';
import type {
  AdapterWarning,
  HarnessDetection,
  IndexRunResult,
  IndexStatus,
} from './types.js';

export class AtlasIndexer {
  private readonly adapters: HarnessAdapter[];
  private readonly db: AtlasIndexDb;
  private readonly env: PathEnv;
  private activeRun: Promise<IndexRunResult> | null = null;
  private lastWarnings: AdapterWarning[] = [];
  private lastRun: IndexRunResult | undefined;

  constructor(adapters: HarnessAdapter[], db: AtlasIndexDb, env: PathEnv) {
    this.adapters = adapters;
    this.db = db;
    this.env = env;
  }

  get isIndexing(): boolean {
    return this.activeRun !== null;
  }

  detectAll(): HarnessDetection[] {
    return this.adapters.map((a) => ({
      ...a.detect(this.env),
      retention: a.getRetentionPolicy(this.env),
    }));
  }

  getStatus(): IndexStatus {
    const stats = this.db.getStats();
    const lastIndexedRaw = this.db.getMeta('last_indexed_at');
    return {
      cacheDbPath: this.db.dbPath,
      isIndexing: this.isIndexing,
      lastIndexedAt: lastIndexedRaw ? Number(lastIndexedRaw) : undefined,
      totalSessions: stats.totalSessions,
      totalMessages: stats.totalMessages,
      totalProjects: stats.totalProjects,
      totalStorageBytes: stats.totalStorageBytes,
      harnessCounts: stats.harnessCounts,
      detectedHarnesses: this.detectAll(),
      lastWarnings: this.lastWarnings,
      lastRun: this.lastRun,
    };
  }

  async indexAll(opts: { force?: boolean } = {}): Promise<IndexRunResult> {
    if (this.activeRun) {
      return this.activeRun;
    }

    const run = this.executeIndex(Boolean(opts.force));
    this.activeRun = run;
    try {
      const result = await run;
      this.lastRun = result;
      this.lastWarnings = result.warnings;
      return result;
    } finally {
      this.activeRun = null;
    }
  }

  private async executeIndex(force: boolean): Promise<IndexRunResult> {
    const startedAt = Date.now();
    const warnings: AdapterWarning[] = [];
    let sourcesScanned = 0;
    let sourcesIndexed = 0;
    let sourcesSkipped = 0;
    let sourcesRemoved = 0;
    let sessionsIndexed = 0;
    let messagesIndexed = 0;

    for (const adapter of this.adapters) {
      const detection = adapter.detect(this.env);
      if (!detection.detected) {
        // Still clean up any previously indexed sources for this harness
        for (const staleKey of this.db.listSourceKeysByHarness(adapter.id)) {
          this.db.deleteSource(staleKey);
          sourcesRemoved += 1;
        }
        continue;
      }

      let sources;
      try {
        sources = await adapter.scanSources(this.env, warnings);
      } catch (err) {
        warnings.push({
          harness: adapter.id,
          code: 'SCAN_ERROR',
          message: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      const activeKeys = new Set(sources.map((s) => s.sourceKey));
      for (const existingKey of this.db.listSourceKeysByHarness(adapter.id)) {
        if (!activeKeys.has(existingKey)) {
          this.db.deleteSource(existingKey);
          sourcesRemoved += 1;
        }
      }

      for (const source of sources) {
        sourcesScanned += 1;

        if (!force) {
          const prev = this.db.getSource(source.sourceKey);
          if (
            prev &&
            Math.abs(prev.mtimeMs - source.mtimeMs) < 1 &&
            prev.sizeBytes === source.sizeBytes
          ) {
            sourcesSkipped += 1;
            continue;
          }
        }

        try {
          const bundles = await adapter.parseSource(source, this.env, warnings);
          this.db.upsertSourceAndSessions(source, bundles);
          sourcesIndexed += 1;
          sessionsIndexed += bundles.length;
          for (const b of bundles) messagesIndexed += b.messages.length;
        } catch (err) {
          warnings.push({
            harness: adapter.id,
            path: source.path,
            code: 'PARSE_ERROR',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    const finishedAt = Date.now();
    this.db.setMeta('last_indexed_at', String(finishedAt));

    return {
      startedAt,
      finishedAt,
      durationMs: finishedAt - startedAt,
      sourcesScanned,
      sourcesIndexed,
      sourcesSkipped,
      sourcesRemoved,
      sessionsIndexed,
      messagesIndexed,
      warnings,
    };
  }
}
