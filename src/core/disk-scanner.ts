import fs from 'node:fs/promises';
import path from 'node:path';
import type { HarnessAdapter } from '../adapters/base.js';
import type { PathEnv } from './paths.js';
import type {
  AdapterWarning,
  DiskAgeBuckets,
  DiskCategory,
  DiskCategoryBreakdown,
  DiskMonthlyBucket,
  DiskReport,
  DiskTopEntry,
  HarnessDiskRootSummary,
  HarnessDiskSummary,
  ReclaimSafety,
} from './types.js';

const ALL_CATEGORIES: DiskCategory[] = [
  'chats',
  'databases',
  'cache',
  'logs',
  'snapshots',
  'runtime',
  'other',
];

export function categorySafety(category: DiskCategory): ReclaimSafety {
  if (category === 'cache' || category === 'logs') return 'reclaimable';
  if (category === 'snapshots') return 'reviewable';
  if (category === 'runtime') return 'runtime';
  return 'core';
}

function emptyAgeBuckets(): DiskAgeBuckets {
  return { lt30d: 0, d30to90: 0, d90to180: 0, gt180d: 0 };
}

function addToAgeBuckets(buckets: DiskAgeBuckets, bytes: number, mtimeMs: number, now: number): void {
  const ageMs = Math.max(0, now - mtimeMs);
  const days = ageMs / 86_400_000;
  if (days < 30) buckets.lt30d += bytes;
  else if (days < 90) buckets.d30to90 += bytes;
  else if (days < 180) buckets.d90to180 += bytes;
  else buckets.gt180d += bytes;
}

function toMonthKey(ms: number): string | undefined {
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  if (y < 2015 || y > 2100) return undefined;
  return `${y}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function finalizeMonthly(map: Map<string, { bytes: number; fileCount: number }>): DiskMonthlyBucket[] {
  const sorted = [...map.keys()].sort();
  let cumulative = 0;
  return sorted.map((month) => {
    const item = map.get(month)!;
    cumulative += item.bytes;
    return {
      month,
      bytes: item.bytes,
      cumulativeBytes: cumulative,
      fileCount: item.fileCount,
    };
  });
}

function pushTop(arr: DiskTopEntry[], item: DiskTopEntry, maxLen: number): void {
  if (arr.length >= maxLen && item.bytes <= arr[arr.length - 1].bytes) return;
  arr.push(item);
  arr.sort((a, b) => b.bytes - a.bytes);
  if (arr.length > maxLen) arr.length = maxLen;
}

interface DirWorkItem {
  dirPath: string;
  relDir: string;
  depth: number;
  trackDirKey?: string;
}

/**
 * Strictly read-only, bounded-concurrency disk usage scanner.
 * Only calls readdir()/lstat() — never opens or reads file contents.
 * Never follows symlinks to avoid cycles or double-counting.
 */
export async function scanDiskUsage(
  adapters: HarnessAdapter[],
  env: PathEnv,
  opts: { topFilesLimit?: number; topDirsLimit?: number; concurrency?: number } = {},
): Promise<DiskReport> {
  const startedAt = Date.now();
  const topFilesLimit = opts.topFilesLimit ?? 30;
  const topDirsLimit = opts.topDirsLimit ?? 20;
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 16, 32));

  const warnings: AdapterWarning[] = [];
  const globalAge = emptyAgeBuckets();
  const globalMonthMap = new Map<string, { bytes: number; fileCount: number }>();
  const topFiles: DiskTopEntry[] = [];
  const topDirectories: DiskTopEntry[] = [];

  const recordGlobal = (bytes: number, mtimeMs: number) => {
    addToAgeBuckets(globalAge, bytes, mtimeMs, startedAt);
    const mk = toMonthKey(mtimeMs);
    if (mk) {
      const gm = globalMonthMap.get(mk) ?? { bytes: 0, fileCount: 0 };
      gm.bytes += bytes;
      gm.fileCount += 1;
      globalMonthMap.set(mk, gm);
    }
  };

  const scanAdapter = async (adapter: HarnessAdapter): Promise<HarnessDiskSummary> => {
    const spec = adapter.getDiskRules(env);
    const retention = adapter.getRetentionPolicy(env);
    const catTotals = new Map<DiskCategory, { bytes: number; fileCount: number }>();
    for (const c of ALL_CATEGORIES) catTotals.set(c, { bytes: 0, fileCount: 0 });

    const hAge = emptyAgeBuckets();
    const hMonthMap = new Map<string, { bytes: number; fileCount: number }>();
    const rootsSummary: HarnessDiskRootSummary[] = [];

    let hTotalBytes = 0;
    let hTotalFiles = 0;
    let anyDetected = false;

    const recordFile = (
      fullPath: string,
      bytes: number,
      mtimeMs: number,
      cat: DiskCategory,
      safety: ReclaimSafety,
    ) => {
      hTotalBytes += bytes;
      hTotalFiles += 1;

      const ct = catTotals.get(cat)!;
      ct.bytes += bytes;
      ct.fileCount += 1;

      addToAgeBuckets(hAge, bytes, mtimeMs, startedAt);
      const mk = toMonthKey(mtimeMs);
      if (mk) {
        const hm = hMonthMap.get(mk) ?? { bytes: 0, fileCount: 0 };
        hm.bytes += bytes;
        hm.fileCount += 1;
        hMonthMap.set(mk, hm);
      }

      recordGlobal(bytes, mtimeMs);

      pushTop(
        topFiles,
        {
          harness: adapter.id,
          category: cat,
          safety,
          path: fullPath,
          bytes,
          fileCount: 1,
          mtimeMs,
          isDirectory: false,
        },
        topFilesLimit,
      );
    };

    for (const rule of spec.rules) {
      let rootStat;
      try {
        rootStat = await fs.lstat(rule.rootPath);
      } catch {
        rootsSummary.push({
          label: rule.label,
          path: rule.rootPath,
          exists: false,
          bytes: 0,
          fileCount: 0,
        });
        continue;
      }

      anyDetected = true;
      let rootBytes = 0;
      let rootFiles = 0;
      const excludeSet = new Set((rule.excludeNames ?? []).map((n) => n.toLowerCase()));

      if (!rootStat.isDirectory()) {
        if (!rootStat.isSymbolicLink()) {
          const cat = rule.classify(path.basename(rule.rootPath), false);
          const safety = categorySafety(cat);
          rootBytes += rootStat.size;
          rootFiles += 1;
          recordFile(rule.rootPath, rootStat.size, rootStat.mtimeMs, cat, safety);
        }
        rootsSummary.push({
          label: rule.label,
          path: rule.rootPath,
          exists: true,
          bytes: rootBytes,
          fileCount: rootFiles,
        });
        continue;
      }

      const dirAgg = new Map<
        string,
        { bytes: number; fileCount: number; mtimeMs: number; category: DiskCategory }
      >();

      const queue: DirWorkItem[] = [{ dirPath: rule.rootPath, relDir: '', depth: 0 }];
      let qIdx = 0;

      const processDir = async (item: DirWorkItem): Promise<void> => {
        let entries;
        try {
          entries = await fs.readdir(item.dirPath, { withFileTypes: true });
        } catch (err) {
          warnings.push({
            harness: adapter.id,
            path: item.dirPath,
            code: 'READDIR_ERROR',
            message: err instanceof Error ? err.message : String(err),
          });
          return;
        }

        const filesToStat: Array<{ fullPath: string; relPath: string }> = [];

        for (const entry of entries) {
          if (entry.isSymbolicLink()) continue;
          if (item.depth === 0 && excludeSet.has(entry.name.toLowerCase())) continue;

          const fullPath = path.join(item.dirPath, entry.name);
          const relPath = item.relDir ? `${item.relDir}/${entry.name}` : entry.name;

          if (entry.isDirectory()) {
            const nextTrackKey =
              item.depth === 0 || item.depth === 1 ? fullPath : item.trackDirKey;
            if ((item.depth === 0 || item.depth === 1) && !dirAgg.has(fullPath)) {
              dirAgg.set(fullPath, {
                bytes: 0,
                fileCount: 0,
                mtimeMs: 0,
                category: rule.classify(relPath, true),
              });
            }
            queue.push({
              dirPath: fullPath,
              relDir: relPath,
              depth: item.depth + 1,
              trackDirKey: nextTrackKey,
            });
          } else {
            filesToStat.push({ fullPath, relPath });
          }
        }

        if (filesToStat.length === 0) return;

        // Stat files inside this directory concurrently (bounded chunk to avoid EMFILE)
        const STAT_BATCH = 32;
        for (let i = 0; i < filesToStat.length; i += STAT_BATCH) {
          const slice = filesToStat.slice(i, i + STAT_BATCH);
          const stats = await Promise.all(
            slice.map(async (f) => {
              try {
                const st = await fs.lstat(f.fullPath);
                return { f, st };
              } catch (err) {
                warnings.push({
                  harness: adapter.id,
                  path: f.fullPath,
                  code: 'STAT_ERROR',
                  message: err instanceof Error ? err.message : String(err),
                });
                return undefined;
              }
            }),
          );

          for (const res of stats) {
            if (!res) continue;
            const { f, st } = res;
            if (st.isSymbolicLink() || !st.isFile()) continue;

            const cat = rule.classify(f.relPath, false);
            const safety = categorySafety(cat);
            rootBytes += st.size;
            rootFiles += 1;
            recordFile(f.fullPath, st.size, st.mtimeMs, cat, safety);

            if (item.trackDirKey) {
              const da = dirAgg.get(item.trackDirKey);
              if (da) {
                da.bytes += st.size;
                da.fileCount += 1;
                if (st.mtimeMs > da.mtimeMs) da.mtimeMs = st.mtimeMs;
              }
            }
          }
        }
      };

      // Bounded worker pool draining the BFS directory queue in parallel
      const workers = Array.from({ length: concurrency }, async () => {
        while (qIdx < queue.length) {
          const cur = queue[qIdx++];
          await processDir(cur);
        }
      });

      // Wait until all workers finish and no newly queued items remain
      await Promise.all(workers);
      while (qIdx < queue.length) {
        const drainers = Array.from({ length: Math.min(concurrency, queue.length - qIdx) }, async () => {
          while (qIdx < queue.length) {
            const cur = queue[qIdx++];
            await processDir(cur);
          }
        });
        await Promise.all(drainers);
      }

      for (const [dirPath, agg] of dirAgg.entries()) {
        if (agg.bytes <= 0) continue;
        pushTop(
          topDirectories,
          {
            harness: adapter.id,
            category: agg.category,
            safety: categorySafety(agg.category),
            path: dirPath,
            bytes: agg.bytes,
            fileCount: agg.fileCount,
            mtimeMs: agg.mtimeMs,
            isDirectory: true,
          },
          topDirsLimit,
        );
      }

      rootsSummary.push({
        label: rule.label,
        path: rule.rootPath,
        exists: true,
        bytes: rootBytes,
        fileCount: rootFiles,
      });
    }

    const categories: DiskCategoryBreakdown[] = ALL_CATEGORIES.map((category) => {
      const val = catTotals.get(category)!;
      return {
        category,
        safety: categorySafety(category),
        bytes: val.bytes,
        fileCount: val.fileCount,
      };
    });

    let reclaimableBytes = 0;
    let reviewableBytes = 0;
    let runtimeBytes = 0;
    let coreBytes = 0;
    for (const c of categories) {
      if (c.safety === 'reclaimable') reclaimableBytes += c.bytes;
      else if (c.safety === 'reviewable') reviewableBytes += c.bytes;
      else if (c.safety === 'runtime') runtimeBytes += c.bytes;
      else coreBytes += c.bytes;
    }

    return {
      harness: adapter.id,
      displayName: adapter.displayName,
      detected: anyDetected,
      totalBytes: hTotalBytes,
      reclaimableBytes,
      reviewableBytes,
      runtimeBytes,
      coreBytes,
      totalFiles: hTotalFiles,
      retention,
      roots: rootsSummary,
      categories,
      ageBuckets: hAge,
      monthlyGrowth: finalizeMonthly(hMonthMap),
    };
  };

  // Run all adapters concurrently as well!
  const harnessSummaries = await Promise.all(adapters.map((a) => scanAdapter(a)));
  harnessSummaries.sort((a, b) => b.totalBytes - a.totalBytes);

  const totalBytes = harnessSummaries.reduce((s, h) => s + h.totalBytes, 0);
  const reclaimableBytes = harnessSummaries.reduce((s, h) => s + h.reclaimableBytes, 0);
  const reviewableBytes = harnessSummaries.reduce((s, h) => s + h.reviewableBytes, 0);
  const runtimeBytes = harnessSummaries.reduce((s, h) => s + h.runtimeBytes, 0);
  const coreBytes = harnessSummaries.reduce((s, h) => s + h.coreBytes, 0);
  const totalFiles = harnessSummaries.reduce((s, h) => s + h.totalFiles, 0);

  return {
    generatedAt: startedAt,
    durationMs: Date.now() - startedAt,
    cached: false,
    totalBytes,
    reclaimableBytes,
    reviewableBytes,
    runtimeBytes,
    coreBytes,
    totalFiles,
    ageBuckets: globalAge,
    monthlyGrowth: finalizeMonthly(globalMonthMap),
    harnesses: harnessSummaries,
    topDirectories,
    topFiles,
    warnings,
  };
}
