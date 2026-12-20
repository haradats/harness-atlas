import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Download,
  History,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import type {
  CleanupCandidate,
  CleanupExecuteResult,
  CleanupHistoryEntry,
  CleanupPlan,
} from '../api/client.js';
import { api } from '../api/client.js';
import { useI18n } from '../i18n.js';
import {
  copyToClipboard,
  formatBytes,
  formatDateRange,
  formatDateTime,
  formatExpiryLabel,
  getAgeInfo,
} from '../lib/format.js';
import { HarnessBadge } from './HarnessBadge.js';

type AgeFilter = 'all' | '30' | '90' | '180';

function toMonthKey(ms?: number): string | null {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return null;
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function InlineCopy({ text, label }: { text: string; label: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        if (await copyToClipboard(text)) {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        }
      }}
      className="inline-flex items-center gap-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-0.5 text-[10px] font-mono text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
      title={text}
    >
      {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
      <span>{copied ? t('Copied', 'コピー済') : label}</span>
    </button>
  );
}

function CandidateRow({
  cand,
  checked,
  onToggle,
}: {
  cand: CleanupCandidate;
  checked: boolean;
  onToggle: (id: string) => void;
}) {
  const { lang, t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const expiry = formatExpiryLabel(cand.expiresAt, lang);
  const age = getAgeInfo(cand.mtimeMs, lang);
  const rangeStr = formatDateRange(cand.oldestMtimeMs, cand.mtimeMs);

  return (
    <div
      className={`p-3.5 space-y-1.5 transition-colors ${
        checked
          ? 'bg-amber-50/45 dark:bg-amber-950/15'
          : 'hover:bg-slate-50/80 dark:hover:bg-slate-800/30'
      }`}
    >
      <div className="flex items-start gap-3">
        <input
          type="checkbox"
          checked={checked}
          disabled={!cand.canTrash}
          onChange={() => onToggle(cand.id)}
          className="mt-1 rounded border-slate-300 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
        />
        <div className="flex-1 min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <HarnessBadge harness={cand.harness} compact />
            <span className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
              {lang === 'ja' ? cand.titleJa : cand.titleEn}
            </span>
            {age && (
              <span
                className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium shrink-0 ${age.badgeClass}`}
                title={t(`Last updated ${age.days} day(s) ago`, `最終更新から ${age.days} 日経過`)}
              >
                <Clock className="h-2.5 w-2.5" />
                {age.label}
              </span>
            )}
            {rangeStr !== '-' && (
              <span className="text-[10px] font-mono text-slate-400 shrink-0">
                {rangeStr}
              </span>
            )}
            {expiry && (
              <span className="rounded bg-rose-100 text-rose-800 dark:bg-rose-950/70 dark:text-rose-300 px-1.5 py-0.5 text-[10px] font-medium shrink-0">
                {expiry.label}
              </span>
            )}
            <span className="ml-auto font-mono text-xs font-semibold shrink-0">
              {formatBytes(cand.bytes)}
            </span>
          </div>

          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            {lang === 'ja' ? cand.impactJa : cand.impactEn}
          </p>

          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            {cand.paths.length > 0 && (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                className="inline-flex items-center gap-1 text-[10px] text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
              >
                {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                <span>
                  {t(
                    `${cand.paths.length} path(s) · ${cand.fileCount} file(s)`,
                    `${cand.paths.length} パス · ${cand.fileCount} ファイル`,
                  )}
                </span>
              </button>
            )}
            {cand.sessionId && (
              <a
                href={api.getSessionExportUrl(cand.sessionId)}
                className="inline-flex items-center gap-1 rounded border border-slate-300 dark:border-slate-700 px-2 py-0.5 text-[10px] font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <Download className="h-3 w-3" />
                {t('Export .md', '.md退避')}
              </a>
            )}
            {cand.guidedCommand && (
              <InlineCopy text={cand.guidedCommand} label={cand.guidedCommand} />
            )}
          </div>

          {expanded && cand.paths.length > 0 && (
            <div className="mt-1.5 rounded bg-slate-100 dark:bg-slate-950 p-2 space-y-0.5 font-mono text-[10px] text-slate-600 dark:text-slate-400 max-h-40 overflow-auto">
              {cand.paths.map((p) => (
                <div key={p} className="truncate" title={p}>
                  {p}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function SectionHeaderCheckbox({
  items,
  selectedIds,
  onToggleMany,
}: {
  items: CleanupCandidate[];
  selectedIds: Set<string>;
  onToggleMany: (ids: string[], select: boolean) => void;
}) {
  const trashable = items.filter((c) => c.canTrash);
  const selectedCount = trashable.filter((c) => selectedIds.has(c.id)).length;
  const allSelected = trashable.length > 0 && selectedCount === trashable.length;

  return (
    <input
      type="checkbox"
      checked={allSelected}
      disabled={trashable.length === 0}
      onChange={() =>
        onToggleMany(
          trashable.map((c) => c.id),
          !allSelected,
        )
      }
      className="rounded border-slate-400 cursor-pointer disabled:opacity-40"
    />
  );
}

export function CleanupView({
  refreshToken,
  allowCleanup,
  onCleanupDone,
}: {
  refreshToken: number;
  allowCleanup: boolean;
  onCleanupDone: () => void;
}) {
  const { lang, t } = useI18n();
  const [candidates, setCandidates] = useState<CleanupCandidate[]>([]);
  const [history, setHistory] = useState<CleanupHistoryEntry[]>([]);
  const [defaultExportDir, setDefaultExportDir] = useState('');
  const [totalTrackedBytes, setTotalTrackedBytes] = useState(0);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [sessionTab, setSessionTab] = useState<'expiring' | 'largest' | 'all'>('all');
  const [ageFilter, setAgeFilter] = useState<AgeFilter>('all');
  const [monthFilter, setMonthFilter] = useState<string | null>(null);

  const [plan, setPlan] = useState<CleanupPlan | null>(null);
  const [planning, setPlanning] = useState(false);
  const [exportFirst, setExportFirst] = useState(true);
  const [acceptedRisk, setAcceptedRisk] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [receipt, setReceipt] = useState<CleanupExecuteResult | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    api
      .getCleanupCandidates()
      .then((res) => {
        setCandidates(res.candidates);
        setHistory(res.history);
        setDefaultExportDir(res.defaultExportDir);
        setTotalTrackedBytes(res.totalTrackedBytes ?? 0);
      })
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
  }, [load, refreshToken]);

  const toggleId = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleMany = (ids: string[], select: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (select) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };

  // Age summary counts across all candidates
  const ageStats = useMemo(() => {
    const now = Date.now();
    const out: Record<AgeFilter, { count: number; bytes: number }> = {
      all: { count: 0, bytes: 0 },
      '30': { count: 0, bytes: 0 },
      '90': { count: 0, bytes: 0 },
      '180': { count: 0, bytes: 0 },
    };
    for (const c of candidates) {
      out.all.count += 1;
      out.all.bytes += c.bytes;
      const days = Math.floor(Math.max(0, now - c.mtimeMs) / 86_400_000);
      if (days >= 30) {
        out['30'].count += 1;
        out['30'].bytes += c.bytes;
      }
      if (days >= 90) {
        out['90'].count += 1;
        out['90'].bytes += c.bytes;
      }
      if (days >= 180) {
        out['180'].count += 1;
        out['180'].bytes += c.bytes;
      }
    }
    return out;
  }, [candidates]);

  // Monthly mini-timeline buckets across all candidates
  const monthlyBuckets = useMemo(() => {
    const map = new Map<string, { month: string; bytes: number; count: number; latestMs: number }>();
    for (const c of candidates) {
      const mk = toMonthKey(c.mtimeMs);
      if (!mk) continue;
      const prev = map.get(mk) ?? { month: mk, bytes: 0, count: 0, latestMs: 0 };
      prev.bytes += c.bytes;
      prev.count += 1;
      if (c.mtimeMs > prev.latestMs) prev.latestMs = c.mtimeMs;
      map.set(mk, prev);
    }
    return [...map.values()].sort((a, b) => a.month.localeCompare(b.month)).slice(-14);
  }, [candidates]);

  const maxMonthBytes = Math.max(1, ...monthlyBuckets.map((b) => b.bytes));

  // Filter predicate by age and selected month
  const matchesTimeFilter = useCallback(
    (c: CleanupCandidate) => {
      if (ageFilter !== 'all') {
        const days = Math.floor(Math.max(0, Date.now() - c.mtimeMs) / 86_400_000);
        if (days < Number(ageFilter)) return false;
      }
      if (monthFilter) {
        if (toMonthKey(c.mtimeMs) !== monthFilter) return false;
      }
      return true;
    },
    [ageFilter, monthFilter],
  );

  const filteredCandidates = useMemo(
    () => candidates.filter(matchesTimeFilter),
    [candidates, matchesTimeFilter],
  );

  const reclaimable = useMemo(
    () => filteredCandidates.filter((c) => c.tier === 'reclaimable'),
    [filteredCandidates],
  );
  const reviewable = useMemo(
    () => filteredCandidates.filter((c) => c.tier === 'reviewable'),
    [filteredCandidates],
  );
  const sessions = useMemo(() => {
    const allSess = filteredCandidates.filter((c) => c.tier === 'session');
    if (sessionTab === 'expiring') {
      const thr = Date.now() + 7 * 86_400_000;
      return allSess.filter((s) => s.expiresAt != null && s.expiresAt <= thr);
    }
    if (sessionTab === 'largest') {
      return [...allSess].sort((a, b) => b.bytes - a.bytes).slice(0, 40);
    }
    return allSess;
  }, [filteredCandidates, sessionTab]);

  // Selection totals & tier breakdown
  const selection = useMemo(() => {
    let bytes = 0;
    let files = 0;
    let reclaimBytes = 0;
    let reviewBytes = 0;
    let sessionBytes = 0;
    for (const c of candidates) {
      if (!selectedIds.has(c.id)) continue;
      bytes += c.bytes;
      files += c.fileCount;
      if (c.tier === 'reclaimable') reclaimBytes += c.bytes;
      else if (c.tier === 'reviewable') reviewBytes += c.bytes;
      else sessionBytes += c.bytes;
    }
    return { bytes, files, reclaimBytes, reviewBytes, sessionBytes };
  }, [candidates, selectedIds]);

  const totalCandidatesBytes = useMemo(
    () => candidates.filter((c) => c.canTrash).reduce((s, c) => s + c.bytes, 0),
    [candidates],
  );
  const barDenominator = totalTrackedBytes > 0 ? totalTrackedBytes : Math.max(1, totalCandidatesBytes);
  const freedPct = barDenominator > 0 ? (selection.bytes / barDenominator) * 100 : 0;

  const sectionBytes = (list: CleanupCandidate[]) => {
    let selected = 0;
    let total = 0;
    for (const c of list) {
      total += c.bytes;
      if (selectedIds.has(c.id)) selected += c.bytes;
    }
    return { selected, total };
  };

  const rBytes = sectionBytes(reclaimable);
  const vBytes = sectionBytes(reviewable);
  const sBytes = sectionBytes(sessions);

  const selectSafeCacheLogs = () => {
    setSelectedIds(new Set(candidates.filter((c) => c.tier === 'reclaimable' && c.canTrash).map((c) => c.id)));
  };

  const selectFilteredTrashable = () => {
    const ids = [...reclaimable, ...reviewable, ...sessions]
      .filter((c) => c.canTrash)
      .map((c) => c.id);
    toggleMany(ids, true);
  };

  const handlePreview = async () => {
    if (selectedIds.size === 0) return;
    setPlanning(true);
    setError(null);
    try {
      const p = await api.planCleanup([...selectedIds]);
      setAcceptedRisk(false);
      setPlan(p);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPlanning(false);
    }
  };

  const handleExecute = async () => {
    if (!plan) return;
    setExecuting(true);
    setError(null);
    try {
      const res = await api.executeCleanup({
        candidateIds: plan.items.map((i) => i.candidateId),
        exportSessionsFirst: exportFirst,
      });
      setReceipt(res);
      setPlan(null);
      setAcceptedRisk(false);
      setSelectedIds(new Set());
      load();
      onCleanupDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExecuting(false);
    }
  };

  const hasTimeFilter = ageFilter !== 'all' || monthFilter !== null;
  const requiresRiskAck = Boolean(
    plan?.items.some((i) => i.tier === 'reviewable' || i.tier === 'session'),
  );

  return (
    <div className="h-full overflow-y-auto p-5 max-w-6xl mx-auto w-full space-y-5">
      {/* Header & safety banner */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
              {t('Guided Safe Cleanup', '安全クリーンアップ支援')}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {t(
                'Always previews first (Dry-Run) and moves selected targets to the OS Recycle Bin — never permanent rm -rf.',
                '必ず Dry-Run プレビューで確認してから OS のごみ箱へ移動します（完全削除は一切行いません）。',
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={load}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            {t('Refresh', '更新')}
          </button>
        </div>

        <div className="rounded-lg border border-emerald-300/70 dark:border-emerald-900/70 bg-emerald-50/50 dark:bg-emerald-950/25 px-4 py-2 text-xs text-emerald-800 dark:text-emerald-200 flex items-center gap-2">
          <ShieldCheck className="h-4 w-4 shrink-0" />
          <span>
            {t(
              'Protected by backend guardrails: credentials, settings, active SQLite DBs, runtime binaries/extensions, and Codex rollout files are blocked from direct trash moves.',
              'バックエンド保護ガードレール: 認証情報・設定ファイル・稼働中 SQLite DB・ツール本体/拡張・Codex 生ロールアウトは直接削除から厳格に保護されています。',
            )}
          </span>
        </div>

        {!allowCleanup && (
          <div className="rounded-lg border border-sky-300/70 dark:border-sky-900/70 bg-sky-50/60 dark:bg-sky-950/30 px-4 py-2 text-xs text-sky-900 dark:text-sky-200 flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>
              {t(
                'Running in Read-Only mode: Dry-Run previews and Markdown export are enabled. To move items to the OS Recycle Bin, relaunch with `hatlas serve --allow-cleanup` (or choose [c] in `hatlas`).',
                '現在は読み取り専用モードです（Dry-Run プレビューと Markdown 退避のみ有効）。ごみ箱への移動を有効にするには `hatlas serve --allow-cleanup`（または `hatlas` 起動時に [c]）で起動してください。',
              )}
            </span>
          </div>
        )}

        {error && (
          <div className="rounded-lg border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/30 px-4 py-2 text-xs text-red-700 dark:text-red-300">
            {error}
          </div>
        )}

        {receipt && (
          <div className="rounded-lg border border-emerald-400/70 dark:border-emerald-800 bg-emerald-50/70 dark:bg-emerald-950/30 px-4 py-3 text-xs space-y-1">
            <div className="flex items-center justify-between gap-2 font-semibold text-emerald-800 dark:text-emerald-200">
              <span className="inline-flex items-center gap-1.5">
                <CheckCircle2 className="h-4 w-4" />
                {t(
                  `Moved ${receipt.moved.length} item(s) to Recycle Bin (${formatBytes(receipt.bytesFreed)})`,
                  `${receipt.moved.length} 件をごみ箱へ移動しました（${formatBytes(receipt.bytesFreed)}）`,
                )}
              </span>
              <button
                type="button"
                onClick={() => setReceipt(null)}
                className="p-0.5 rounded hover:bg-emerald-200/60 dark:hover:bg-emerald-900/50 cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            {receipt.exported.length > 0 && (
              <div className="text-[11px] text-emerald-700 dark:text-emerald-300">
                {t(
                  `Exported ${receipt.exported.length} session(s) to Markdown in ${receipt.exportDir}`,
                  `${receipt.exported.length} 件のセッションを Markdown 退避しました (${receipt.exportDir})`,
                )}
              </div>
            )}
            {receipt.failed.length > 0 && (
              <div className="text-[11px] text-red-600 dark:text-red-400">
                {t(`Failed: ${receipt.failed.length}`, `失敗: ${receipt.failed.length} 件`)}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Prominent Sticky "Estimated Freed" Summary Bar */}
      <div className="sticky top-0 z-10 rounded-xl border border-slate-300/80 dark:border-slate-700 bg-white/95 dark:bg-slate-900/95 backdrop-blur px-4 py-3 shadow-md space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
              {t('Estimated Freed', '解放予定サイズ')}
            </span>
            <span
              className={`text-2xl font-bold font-mono ${
                selection.bytes > 0
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-slate-400 dark:text-slate-500'
              }`}
            >
              {formatBytes(selection.bytes)}
            </span>
            <span className="text-xs text-slate-500 dark:text-slate-400">
              {t(
                `${selectedIds.size} item(s) · ${selection.files.toLocaleString()} file(s)`,
                `${selectedIds.size} 件 · ${selection.files.toLocaleString()} ファイル`,
              )}
              {totalTrackedBytes > 0 && selection.bytes > 0 && (
                <span className="ml-1.5 font-mono text-amber-600 dark:text-amber-400">
                  ({freedPct.toFixed(1)}% {t('of total', '全体比')})
                </span>
              )}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <button
              type="button"
              onClick={selectSafeCacheLogs}
              className="rounded-md border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-2.5 py-1 text-amber-800 dark:text-amber-300 font-medium hover:bg-amber-100 dark:hover:bg-amber-900/50 cursor-pointer"
            >
              {t('Select Safe Cache & Logs', 'キャッシュ・ログ全選択')}
            </button>
            {hasTimeFilter && (
              <button
                type="button"
                onClick={selectFilteredTrashable}
                className="rounded-md border border-indigo-300 dark:border-indigo-800 bg-indigo-50 dark:bg-indigo-950/40 px-2.5 py-1 text-indigo-700 dark:text-indigo-300 font-medium hover:bg-indigo-100 dark:hover:bg-indigo-900/50 cursor-pointer"
              >
                {t('Select Filtered', '表示中を一括選択')}
              </button>
            )}
            {selectedIds.size > 0 && (
              <button
                type="button"
                onClick={() => setSelectedIds(new Set())}
                className="rounded-md border border-slate-300 dark:border-slate-700 px-2.5 py-1 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                {t('Clear', '解除')}
              </button>
            )}
            <button
              type="button"
              onClick={handlePreview}
              disabled={selectedIds.size === 0 || planning}
              className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white px-3.5 py-1.5 text-xs font-semibold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Trash2 className="h-3.5 w-3.5" />
              {planning
                ? t('Checking…', '確認中…')
                : t('Preview Cleanup (Dry-Run)', '削除プレビュー (Dry-Run)')}
            </button>
          </div>
        </div>

        {/* Before → After bar & tier breakdown pills */}
        <div className="space-y-1.5">
          <div className="h-2 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden flex">
            <div
              className="bg-amber-500 h-full transition-all"
              style={{ width: `${Math.min(100, (selection.reclaimBytes / barDenominator) * 100)}%` }}
              title={`Cache/Logs: ${formatBytes(selection.reclaimBytes)}`}
            />
            <div
              className="bg-cyan-500 h-full transition-all"
              style={{ width: `${Math.min(100, (selection.reviewBytes / barDenominator) * 100)}%` }}
              title={`Snapshots: ${formatBytes(selection.reviewBytes)}`}
            />
            <div
              className="bg-indigo-500 h-full transition-all"
              style={{ width: `${Math.min(100, (selection.sessionBytes / barDenominator) * 100)}%` }}
              title={`Sessions: ${formatBytes(selection.sessionBytes)}`}
            />
          </div>
          <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono text-slate-500 dark:text-slate-400">
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full bg-amber-500" />
              {t('Cache/Logs:', 'キャッシュ/ログ:')} {formatBytes(selection.reclaimBytes)}
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full bg-cyan-500" />
              {t('Snapshots:', 'スナップショット:')} {formatBytes(selection.reviewBytes)}
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full bg-indigo-500" />
              {t('Sessions:', 'セッション:')} {formatBytes(selection.sessionBytes)}
            </span>
            {totalTrackedBytes > 0 && (
              <span className="ml-auto">
                {formatBytes(totalTrackedBytes)} →{' '}
                <strong className="text-slate-800 dark:text-slate-200">
                  {formatBytes(Math.max(0, totalTrackedBytes - selection.bytes))}
                </strong>
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Visual Age Filter & Monthly Mini-Timeline */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-200">
            <Calendar className="h-3.5 w-3.5 text-indigo-500" />
            <span>{t('Filter by Age & Last-Modified Month', '経過期間・更新時期で絞り込み')}</span>
          </div>
          {hasTimeFilter && (
            <button
              type="button"
              onClick={() => {
                setAgeFilter('all');
                setMonthFilter(null);
              }}
              className="text-[11px] text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
            >
              {t('Reset time filter', '期間フィルタを解除')}
            </button>
          )}
        </div>

        {/* Age chips */}
        <div className="flex flex-wrap gap-2 text-[11px]">
          {(
            [
              { id: 'all', en: 'All', ja: 'すべて', dot: 'bg-slate-400' },
              { id: '30', en: '> 30d', ja: '30日超', dot: 'bg-sky-500' },
              { id: '90', en: '> 90d', ja: '90日超', dot: 'bg-amber-500' },
              { id: '180', en: '> 180d', ja: '180日超', dot: 'bg-rose-500' },
            ] as const
          ).map((chip) => {
            const active = ageFilter === chip.id;
            const stat = ageStats[chip.id];
            return (
              <button
                key={chip.id}
                type="button"
                onClick={() => setAgeFilter(chip.id)}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 cursor-pointer transition-colors ${
                  active
                    ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100'
                    : 'border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <span className={`h-2 w-2 rounded-full ${chip.dot}`} />
                <span className="font-medium">{lang === 'ja' ? chip.ja : chip.en}</span>
                <span className="font-mono opacity-75">· {formatBytes(stat.bytes)}</span>
              </button>
            );
          })}
        </div>

        {/* Monthly bar chart */}
        {monthlyBuckets.length > 0 && (
          <div className="pt-1">
            <div className="h-24 flex items-end gap-1.5">
              {monthlyBuckets.map((b) => {
                const age = getAgeInfo(b.latestMs, lang);
                const hPct = Math.max(8, (b.bytes / maxMonthBytes) * 100);
                const isSelected = monthFilter === b.month;
                return (
                  <button
                    key={b.month}
                    type="button"
                    onClick={() => setMonthFilter(isSelected ? null : b.month)}
                    className="flex-1 flex flex-col items-center gap-1 h-full justify-end group cursor-pointer"
                    title={`${b.month}: ${formatBytes(b.bytes)} (${b.count} item(s))`}
                  >
                    <div
                      className={`w-full rounded-t transition-all ${
                        age?.barColor ?? 'bg-indigo-500'
                      } ${
                        isSelected
                          ? 'ring-2 ring-indigo-500 ring-offset-1 dark:ring-offset-slate-900 opacity-100'
                          : monthFilter
                            ? 'opacity-35 group-hover:opacity-80'
                            : 'opacity-85 group-hover:opacity-100'
                      }`}
                      style={{ height: `${hPct}%` }}
                    />
                    <span
                      className={`text-[9px] font-mono ${
                        isSelected
                          ? 'text-indigo-600 dark:text-indigo-400 font-bold'
                          : 'text-slate-400'
                      }`}
                    >
                      {b.month.slice(2)}
                    </span>
                  </button>
                );
              })}
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-3 text-[10px] text-slate-400">
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-sm bg-emerald-500" /> {t('< 30d', '30日以内')}
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-sm bg-sky-500" /> {t('30–90d', '30〜90日')}
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-sm bg-amber-500" /> {t('90–180d', '90〜180日')}
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-sm bg-rose-500" /> {t('> 180d', '180日超')}
              </span>
              <span className="ml-auto">
                {t('Click a month bar to filter', '棒をクリックするとその月だけ表示')}
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Section 1: Safe reclaimable */}
      <section className="rounded-xl border border-amber-200/80 dark:border-amber-900/60 bg-white dark:bg-slate-900/70 overflow-hidden">
        <div className="px-4 py-2.5 border-b border-amber-200/60 dark:border-amber-900/50 bg-amber-50/50 dark:bg-amber-950/20 flex items-center justify-between text-xs font-semibold text-amber-900 dark:text-amber-200">
          <div className="flex items-center gap-2.5">
            <SectionHeaderCheckbox items={reclaimable} selectedIds={selectedIds} onToggleMany={toggleMany} />
            <span>{t('1. Safe Reclaimable (Cache & Logs)', '1. 安全に削減可能（キャッシュ・ログ）')}</span>
          </div>
          <span className="font-mono">
            {rBytes.selected > 0 ? `${formatBytes(rBytes.selected)} / ` : ''}
            {formatBytes(rBytes.total)}
          </span>
        </div>
        <div className="divide-y divide-slate-200/70 dark:divide-slate-800/70">
          {reclaimable.length === 0 ? (
            <div className="p-4 text-xs text-slate-400">
              {t('Nothing reclaimable matches this filter.', '条件に一致するキャッシュ・ログはありません。')}
            </div>
          ) : (
            reclaimable.map((c) => (
              <CandidateRow key={c.id} cand={c} checked={selectedIds.has(c.id)} onToggle={toggleId} />
            ))
          )}
        </div>
      </section>

      {/* Section 2: Reviewable */}
      <section className="rounded-xl border border-cyan-200/80 dark:border-cyan-900/60 bg-white dark:bg-slate-900/70 overflow-hidden">
        <div className="px-4 py-2.5 border-b border-cyan-200/60 dark:border-cyan-900/50 bg-cyan-50/50 dark:bg-cyan-950/20 flex items-center justify-between text-xs font-semibold text-cyan-900 dark:text-cyan-200">
          <div className="flex items-center gap-2.5">
            <SectionHeaderCheckbox items={reviewable} selectedIds={selectedIds} onToggleMany={toggleMany} />
            <span>{t('2. Reviewable Backups, Snapshots & Media Cache', '2. 確認推奨（バックアップ・スナップショット・添付キャッシュ）')}</span>
          </div>
          <span className="font-mono">
            {vBytes.selected > 0 ? `${formatBytes(vBytes.selected)} / ` : ''}
            {formatBytes(vBytes.total)}
          </span>
        </div>
        <div className="divide-y divide-slate-200/70 dark:divide-slate-800/70">
          {reviewable.length === 0 ? (
            <div className="p-4 text-xs text-slate-400">
              {t('No reviewable items match this filter.', '条件に一致する確認推奨アイテムはありません。')}
            </div>
          ) : (
            reviewable.map((c) => (
              <CandidateRow key={c.id} cand={c} checked={selectedIds.has(c.id)} onToggle={toggleId} />
            ))
          )}
        </div>
      </section>

      {/* Section 3: Sessions archive & clean */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 overflow-hidden">
        <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <SectionHeaderCheckbox items={sessions} selectedIds={selectedIds} onToggleMany={toggleMany} />
            <span className="text-xs font-semibold">
              {t('3. Sessions — Export & Cleanup', '3. セッション（Markdown 退避・整理）')}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1 text-[11px]">
              {(['all', 'expiring', 'largest'] as const).map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setSessionTab(key)}
                  className={`rounded px-2 py-0.5 cursor-pointer ${
                    sessionTab === key
                      ? 'bg-indigo-600 text-white'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  {key === 'expiring'
                    ? t('Expiring soon', '期限間近')
                    : key === 'largest'
                      ? t('Largest', '大容量順')
                      : t('All', 'すべて')}
                </button>
              ))}
            </div>
            <span className="font-mono text-xs text-slate-500 dark:text-slate-400">
              {sBytes.selected > 0 ? `${formatBytes(sBytes.selected)} / ` : ''}
              {formatBytes(sBytes.total)}
            </span>
          </div>
        </div>
        <div className="divide-y divide-slate-200/70 dark:divide-slate-800/70 max-h-96 overflow-y-auto">
          {sessions.length === 0 ? (
            <div className="p-4 text-xs text-slate-400">
              {t('No sessions match this filter.', '該当するセッションがありません。')}
            </div>
          ) : (
            sessions.map((c) => (
              <CandidateRow key={c.id} cand={c} checked={selectedIds.has(c.id)} onToggle={toggleId} />
            ))
          )}
        </div>
      </section>

      {/* Cleanup & Export History */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 overflow-hidden">
        <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 flex items-center gap-2 text-xs font-semibold">
          <History className="h-3.5 w-3.5 text-slate-400" />
          <span>{t('Recent Cleanup & Export History', '最近のクリーンアップ・エクスポート履歴')}</span>
        </div>
        <div className="divide-y divide-slate-200/70 dark:divide-slate-800/70 max-h-56 overflow-y-auto">
          {history.length === 0 ? (
            <div className="p-4 text-xs text-slate-400">
              {t('No operations recorded yet.', 'まだ実行履歴はありません。')}
            </div>
          ) : (
            history.map((h) => (
              <div key={h.id} className="px-4 py-2 text-xs flex flex-wrap items-center gap-2">
                <span
                  className={`rounded px-1.5 py-0.5 text-[10px] font-medium uppercase ${
                    h.action === 'cleanup'
                      ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                      : 'bg-sky-100 text-sky-800 dark:bg-sky-950/60 dark:text-sky-300'
                  }`}
                >
                  {h.action}
                </span>
                <span>{t(`${h.itemCount} item(s)`, `${h.itemCount} 件`)}</span>
                {h.bytesFreed > 0 && (
                  <span className="font-mono text-emerald-600 dark:text-emerald-400">
                    {formatBytes(h.bytesFreed)}
                  </span>
                )}
                {h.exportDir && (
                  <span className="text-[10px] font-mono text-slate-400 truncate max-w-sm">
                    → {h.exportDir}
                  </span>
                )}
                <span className="ml-auto text-[10px] text-slate-400">
                  {formatDateTime(h.executedAt, lang)}
                </span>
              </div>
            ))
          )}
        </div>
      </section>

      {/* Dry-Run Confirmation Modal */}
      {plan && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="w-full max-w-2xl rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden flex flex-col max-h-[85vh]">
            <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <AlertTriangle className="h-4 w-4 text-amber-500" />
                <span>{t('Confirm Move to Recycle Bin (Dry-Run Plan)', 'ごみ箱移動の確認（Dry-Run プラン）')}</span>
              </div>
              <button
                type="button"
                onClick={() => setPlan(null)}
                className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4 text-xs">
              <div className="rounded-lg bg-slate-100 dark:bg-slate-800/80 p-3 flex flex-wrap items-center justify-between gap-2">
                <span>
                  {t(
                    `${plan.items.length} target group(s) · ${plan.totalFiles.toLocaleString()} file(s)`,
                    `${plan.items.length} グループ · ${plan.totalFiles.toLocaleString()} ファイル`,
                  )}
                </span>
                <span className="text-base font-bold font-mono text-amber-600 dark:text-amber-400">
                  {formatBytes(plan.totalBytes)}
                </span>
              </div>

              <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                {plan.items.map((item) => (
                  <div
                    key={item.candidateId}
                    className="rounded border border-slate-200 dark:border-slate-700 p-2.5 space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium truncate">
                        {lang === 'ja' ? item.titleJa : item.titleEn}
                      </span>
                      <span className="font-mono shrink-0">{formatBytes(item.bytes)}</span>
                    </div>
                    <div className="text-[10px] font-mono text-slate-400 space-y-0.5">
                      {item.paths.map((p) => (
                        <div key={p} className="truncate" title={p}>
                          {p}
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>

              {plan.blocked.length > 0 && (
                <div className="rounded border border-slate-300 dark:border-slate-700 p-2.5 text-[11px] space-y-1">
                  <div className="font-semibold text-slate-600 dark:text-slate-300">
                    {t(`Skipped / Protected (${plan.blocked.length}):`, `保護・スキップ対象 (${plan.blocked.length}):`)}
                  </div>
                  {plan.blocked.slice(0, 5).map((b, i) => (
                    <div key={i} className="text-slate-500 truncate">
                      {b.path} — {b.reason}
                    </div>
                  ))}
                </div>
              )}

              {plan.exportableSessionIds.length > 0 && (
                <label className="flex items-start gap-2 rounded-lg border border-sky-200 dark:border-sky-900 bg-sky-50/60 dark:bg-sky-950/30 p-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={exportFirst}
                    onChange={(e) => setExportFirst(e.target.checked)}
                    className="mt-0.5 rounded border-slate-300"
                  />
                  <span>
                    <strong className="block text-sky-900 dark:text-sky-200">
                      {t(
                        `Export ${plan.exportableSessionIds.length} session(s) to Markdown before moving`,
                        `移動前に ${plan.exportableSessionIds.length} 件のセッションを Markdown 退避する`,
                      )}
                    </strong>
                    <span className="text-[10px] font-mono text-slate-500">{defaultExportDir}</span>
                  </span>
                </label>
              )}

              <div className="rounded-lg border border-amber-300/70 dark:border-amber-900/70 bg-amber-50/50 dark:bg-amber-950/25 p-3 text-[11px] text-amber-900 dark:text-amber-200 space-y-2">
                <p>
                  {t(
                    'Items are moved to the OS Recycle Bin (use at your own risk). Close running AI harnesses first to avoid file locks or inconsistent state.',
                    '選択項目は OS のごみ箱へ移動されます（実行は自己責任となります）。ファイルロックや不整合を防ぐため、対象ハーネスを終了した状態で実行することを推奨します。',
                  )}
                </p>
                {allowCleanup && requiresRiskAck && (
                  <label className="flex items-start gap-2 cursor-pointer font-medium">
                    <input
                      type="checkbox"
                      checked={acceptedRisk}
                      onChange={(e) => setAcceptedRisk(e.target.checked)}
                      className="mt-0.5 rounded border-amber-400"
                    />
                    <span>
                      {t(
                        'I have reviewed the target paths and accept responsibility for moving them to the Recycle Bin.',
                        '対象パスを確認し、自己責任でごみ箱へ移動することに同意します。',
                      )}
                    </span>
                  </label>
                )}
              </div>
            </div>

            <div className="px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 bg-slate-50/60 dark:bg-slate-900">
              {!allowCleanup ? (
                <span className="text-[11px] text-slate-500 dark:text-slate-400">
                  {t(
                    'Read-Only mode — start with --allow-cleanup to execute.',
                    '読み取り専用モード — 実行には --allow-cleanup が必要です。',
                  )}
                </span>
              ) : (
                <span />
              )}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setPlan(null);
                    setAcceptedRisk(false);
                  }}
                  disabled={executing}
                  className="rounded-md border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  {t('Cancel', 'キャンセル')}
                </button>
                <button
                  type="button"
                  onClick={handleExecute}
                  disabled={
                    !allowCleanup ||
                    executing ||
                    plan.items.length === 0 ||
                    (requiresRiskAck && !acceptedRisk)
                  }
                  className="inline-flex items-center gap-1.5 rounded-md bg-amber-600 hover:bg-amber-500 text-white px-4 py-1.5 text-xs font-semibold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {executing
                    ? t('Moving to Recycle Bin…', 'ごみ箱へ移動中…')
                    : t('Move to Recycle Bin', 'ごみ箱へ移動する')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
