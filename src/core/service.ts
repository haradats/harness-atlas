import { createDefaultAdapters, type HarnessAdapter } from '../adapters/index.js';
import {
  buildCleanupPlan,
  discoverCleanupCandidates,
  executeCleanupPlan,
  getDefaultExportDir,
} from './cleanup.js';
import { scanDiskUsage } from './disk-scanner.js';
import {
  buildExportFilename,
  exportSessionToFile,
  renderSessionMarkdown,
  type MarkdownExportOptions,
} from './exporter.js';
import { AtlasIndexDb } from './index-db.js';
import { AtlasIndexer } from './indexer.js';
import { resolvePathEnv, type PathEnv } from './paths.js';
import { createOsTrashMover, type TrashMover } from './trash.js';
import type {
  AtlasOverview,
  CleanupCandidate,
  CleanupExecuteResult,
  CleanupHistoryEntry,
  CleanupPlan,
  DiskReport,
  HarnessId,
  IndexRunResult,
  IndexStatus,
  OverviewHarnessRow,
  ProjectDetail,
  ProjectSummary,
  RetentionReport,
  SearchResult,
  SessionDetail,
  SessionListOptions,
} from './types.js';

export const RETENTION_VERIFIED_AT = '2026-12';

export interface AtlasServiceOptions {
  env?: Partial<PathEnv>;
  adapters?: HarnessAdapter[];
  trashMover?: TrashMover;
}

/**
 * Unified application service over core primitives.
 * Both the Hono HTTP server and CLI are thin adapters over this class.
 */
export class AtlasService {
  readonly env: PathEnv;
  readonly adapters: HarnessAdapter[];
  readonly db: AtlasIndexDb;
  readonly indexer: AtlasIndexer;
  readonly trashMover: TrashMover;

  private diskCache: DiskReport | null = null;
  private diskPromise: Promise<DiskReport> | null = null;

  constructor(opts: AtlasServiceOptions = {}) {
    this.env = resolvePathEnv(opts.env);
    this.adapters = opts.adapters ?? createDefaultAdapters();
    this.db = new AtlasIndexDb(this.env.cacheDbPath);
    this.indexer = new AtlasIndexer(this.adapters, this.db, this.env);
    this.trashMover = opts.trashMover ?? createOsTrashMover(this.env.platform);
  }

  close(): void {
    this.db.close();
  }

  invalidateDiskCache(clearPersisted = false): void {
    this.diskCache = null;
    if (clearPersisted) {
      this.db.deleteMeta('disk_report_v2');
    }
  }

  getStatus(): IndexStatus {
    return this.indexer.getStatus();
  }

  async reindex(opts: { force?: boolean } = {}): Promise<{
    run: IndexRunResult;
    status: IndexStatus;
  }> {
    const run = await this.indexer.indexAll({ force: Boolean(opts.force) });
    this.invalidateDiskCache(false);
    return { run, status: this.indexer.getStatus() };
  }

  listProjects(opts?: { sort?: 'updated' | 'size' | 'sessions' | 'name'; q?: string }): ProjectSummary[] {
    return this.db.listProjects(opts);
  }

  getProjectDetail(projectKey: string): ProjectDetail | undefined {
    return this.db.getProjectDetail(projectKey);
  }

  listSessions(opts?: SessionListOptions) {
    return this.db.listSessions(opts);
  }

  getSessionDetail(
    id: string,
    opts?: { includeSystem?: boolean; includeTools?: boolean },
  ): SessionDetail | undefined {
    return this.db.getSessionDetail(id, opts);
  }

  search(opts: {
    query: string;
    harness?: HarnessId;
    role?: string;
    projectKey?: string;
    from?: number;
    to?: number;
    limit?: number;
    offset?: number;
  }): SearchResult {
    return this.db.search(opts);
  }

  getRetentionReport(withinDays = 7): RetentionReport {
    const expiringCounts = this.db.countExpiringSessionsByHarness(withinDays);
    const totalExpiring = Object.values(expiringCounts).reduce((sum, n) => sum + (n ?? 0), 0);
    return {
      verifiedAt: RETENTION_VERIFIED_AT,
      withinDays,
      totalExpiring,
      expiringCounts,
      harnesses: this.adapters.map((a) => ({
        harness: a.id,
        displayName: a.displayName,
        detected: a.detect(this.env).detected,
        expiringCount: expiringCounts[a.id] ?? 0,
        retention: a.getRetentionPolicy(this.env),
      })),
    };
  }

  private enrichDiskReport(base: DiskReport, cached: boolean): DiskReport {
    const adapterMap = new Map(this.adapters.map((a) => [a.id, a]));
    const expiringByHarness = this.db.countExpiringSessionsByHarness(7);
    const harnesses = base.harnesses.map((h) => {
      const adapter = adapterMap.get(h.harness);
      return {
        ...h,
        retention: adapter ? adapter.getRetentionPolicy(this.env) : h.retention,
        expiringCount: expiringByHarness[h.harness] ?? 0,
      };
    });
    const expiringSessionsCount = Object.values(expiringByHarness).reduce(
      (sum, n) => sum + (n ?? 0),
      0,
    );
    return {
      ...base,
      cached,
      harnesses,
      largestSessions: this.db.listSessions({ sort: 'size', order: 'desc', limit: 20 }).sessions,
      projectStorage: this.db.getProjectStorageSummaries().slice(0, 30),
      expiringSessionsCount,
    };
  }

  async getDiskReport(
    opts: { refresh?: boolean; topFilesLimit?: number; topDirsLimit?: number } = {},
  ): Promise<DiskReport> {
    const force = Boolean(opts.refresh);
    const hasCustomLimits = opts.topFilesLimit !== undefined || opts.topDirsLimit !== undefined;

    if (!force && !hasCustomLimits) {
      if (this.diskCache) {
        return this.enrichDiskReport(this.diskCache, true);
      }
      const persisted = this.db.getCachedDiskReport();
      if (persisted) {
        this.diskCache = persisted;
        return this.enrichDiskReport(persisted, true);
      }
    }

    if (!hasCustomLimits && this.diskPromise) {
      const base = await this.diskPromise;
      return this.enrichDiskReport(base, false);
    }

    const runScan = scanDiskUsage(this.adapters, this.env, {
      topFilesLimit: opts.topFilesLimit,
      topDirsLimit: opts.topDirsLimit,
    }).then((report) => {
      this.diskCache = report;
      this.db.setCachedDiskReport(report);
      return report;
    });

    if (!hasCustomLimits) {
      this.diskPromise = runScan.finally(() => {
        this.diskPromise = null;
      });
      const base = await this.diskPromise;
      return this.enrichDiskReport(base, false);
    }

    const base = await runScan;
    return this.enrichDiskReport(base, false);
  }

  async getOverview(opts: { refresh?: boolean; ensureIndexed?: boolean } = {}): Promise<AtlasOverview> {
    const refresh = Boolean(opts.refresh);
    const statusBefore = this.getStatus();

    if (refresh) {
      await this.indexer.indexAll({ force: false });
    } else if (opts.ensureIndexed !== false && !statusBefore.lastIndexedAt) {
      await this.indexer.indexAll({ force: false });
    }

    const [disk, status] = await Promise.all([
      this.getDiskReport({ refresh }),
      Promise.resolve(this.getStatus()),
    ]);
    const retention = this.getRetentionReport(7);
    const retByHarness = new Map(retention.harnesses.map((r) => [r.harness, r.retention]));

    const rows: OverviewHarnessRow[] = disk.harnesses.map((h) => {
      const chatsAndDbBytes = h.categories
        .filter((c) => c.category === 'chats' || c.category === 'databases')
        .reduce((sum, c) => sum + c.bytes, 0);
      return {
        harness: h.harness,
        displayName: h.displayName,
        detected: h.detected,
        totalBytes: h.totalBytes,
        chatsAndDbBytes,
        reclaimableBytes: h.reclaimableBytes,
        reviewableBytes: h.reviewableBytes,
        runtimeBytes: h.runtimeBytes,
        sessionCount: status.harnessCounts[h.harness] ?? 0,
        expiringCount: retention.expiringCounts[h.harness] ?? 0,
        retention: h.retention ?? retByHarness.get(h.harness)!,
      };
    });

    rows.sort((a, b) => b.totalBytes - a.totalBytes);

    return {
      generatedAt: disk.generatedAt,
      cached: Boolean(disk.cached),
      lastIndexedAt: status.lastIndexedAt,
      totalBytes: disk.totalBytes,
      chatsAndDbBytes: rows.reduce((s, r) => s + r.chatsAndDbBytes, 0),
      reclaimableBytes: disk.reclaimableBytes,
      reviewableBytes: disk.reviewableBytes,
      runtimeBytes: disk.runtimeBytes,
      totalSessions: status.totalSessions,
      totalMessages: status.totalMessages,
      totalProjects: status.totalProjects,
      totalExpiring: retention.totalExpiring,
      harnesses: rows,
    };
  }

  getCleanupCandidates(): {
    candidates: CleanupCandidate[];
    history: CleanupHistoryEntry[];
    defaultExportDir: string;
    totalTrackedBytes: number;
  } {
    const candidates = discoverCleanupCandidates(this.adapters, this.db, this.env);
    const history = this.db.listCleanupHistory(30);
    const totalTrackedBytes =
      this.diskCache?.totalBytes ?? this.db.getCachedDiskReport()?.totalBytes ?? 0;
    return {
      candidates,
      history,
      defaultExportDir: getDefaultExportDir(this.env),
      totalTrackedBytes,
    };
  }

  listCleanupHistory(limit = 50): CleanupHistoryEntry[] {
    return this.db.listCleanupHistory(limit);
  }

  planCleanup(candidateIds: string[]): CleanupPlan {
    const allCandidates = discoverCleanupCandidates(this.adapters, this.db, this.env);
    return buildCleanupPlan(candidateIds, allCandidates, this.adapters, this.env);
  }

  async executeCleanup(opts: {
    candidateIds: string[];
    exportSessionsFirst?: boolean;
    exportDir?: string;
  }): Promise<CleanupExecuteResult> {
    const plan = this.planCleanup(opts.candidateIds);
    const result = await executeCleanupPlan(plan, {
      db: this.db,
      adapters: this.adapters,
      env: this.env,
      trashMover: this.trashMover,
      exportSessionsFirst: opts.exportSessionsFirst !== false,
      exportDir: opts.exportDir,
    });

    if (result.moved.length > 0) {
      // Clear both in-memory & persisted disk report so next overview/disk reflects freed space
      this.invalidateDiskCache(true);
      await this.indexer.indexAll({ force: false }).catch(() => {});
    }

    return result;
  }

  renderSessionExport(
    id: string,
    opts?: MarkdownExportOptions,
  ): { filename: string; markdown: string } | undefined {
    const detail = this.db.getSessionDetail(id);
    if (!detail) return undefined;
    return {
      filename: buildExportFilename(detail),
      markdown: renderSessionMarkdown(detail, opts),
    };
  }

  exportSessions(
    sessionIds: string[],
    opts: { outDir?: string; includeThinking?: boolean; includeTools?: boolean } = {},
  ): {
    outDir: string;
    exported: Array<{ sessionId: string; filePath: string; bytes: number }>;
    failed: Array<{ sessionId: string; error: string }>;
  } {
    const outDir =
      opts.outDir && opts.outDir.trim()
        ? opts.outDir.trim()
        : getDefaultExportDir(this.env);
    const exported: Array<{ sessionId: string; filePath: string; bytes: number }> = [];
    const failed: Array<{ sessionId: string; error: string }> = [];

    for (const sid of new Set(sessionIds)) {
      const detail = this.db.getSessionDetail(sid);
      if (!detail) {
        failed.push({ sessionId: sid, error: 'Session not found' });
        continue;
      }
      try {
        const res = exportSessionToFile(detail, outDir, {
          includeThinking: opts.includeThinking !== false,
          includeTools: opts.includeTools !== false,
        });
        exported.push({ sessionId: sid, filePath: res.filePath, bytes: res.bytes });
      } catch (err) {
        failed.push({ sessionId: sid, error: err instanceof Error ? err.message : String(err) });
      }
    }

    if (exported.length > 0) {
      this.db.recordCleanupHistory({
        action: 'export',
        itemCount: exported.length,
        bytesFreed: 0,
        exportDir: outDir,
        summary: { exportedCount: exported.length, files: exported.map((e) => e.filePath) },
      });
    }

    return { outDir, exported, failed };
  }
}

export function createAtlasService(opts: AtlasServiceOptions = {}): AtlasService {
  return new AtlasService(opts);
}
