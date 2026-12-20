import { useEffect, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Database,
  Info,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Wrench,
} from 'lucide-react';
import type { DiskCategory, DiskReport, HarnessId, ReclaimSafety } from '../api/client.js';
import { api } from '../api/client.js';
import { useI18n } from '../i18n.js';
import { copyToClipboard, formatBytes, formatRelativeTime } from '../lib/format.js';
import { HarnessBadge } from './HarnessBadge.js';

const CATEGORY_META: Record<DiskCategory, { en: string; ja: string; color: string }> = {
  chats: { en: 'Chats', ja: '会話データ', color: 'bg-indigo-500' },
  databases: { en: 'SQLite DB', ja: 'SQLite DB', color: 'bg-violet-500' },
  cache: { en: 'Cache', ja: 'キャッシュ', color: 'bg-amber-500' },
  logs: { en: 'Logs', ja: 'ログ', color: 'bg-rose-500' },
  snapshots: { en: 'Snapshots / .bak', ja: 'スナップショット / .bak', color: 'bg-cyan-500' },
  runtime: { en: 'Runtime / Tools', ja: 'ツール本体 / 拡張', color: 'bg-fuchsia-500' },
  other: { en: 'Other', ja: 'その他', color: 'bg-slate-400 dark:bg-slate-600' },
};

function SafetyBadge({ safety }: { safety: ReclaimSafety }) {
  const { t } = useI18n();
  if (safety === 'reclaimable') {
    return (
      <span className="inline-flex items-center rounded bg-amber-100 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300 px-1.5 py-0.5 text-[10px] font-medium shrink-0">
        {t('Reclaimable', '削減候補')}
      </span>
    );
  }
  if (safety === 'reviewable') {
    return (
      <span className="inline-flex items-center rounded bg-cyan-100 text-cyan-800 dark:bg-cyan-950/70 dark:text-cyan-300 px-1.5 py-0.5 text-[10px] font-medium shrink-0">
        {t('Review', '確認推奨')}
      </span>
    );
  }
  if (safety === 'runtime') {
    return (
      <span className="inline-flex items-center rounded bg-fuchsia-100 text-fuchsia-800 dark:bg-fuchsia-950/70 dark:text-fuchsia-300 px-1.5 py-0.5 text-[10px] font-medium shrink-0">
        {t('Runtime', 'ツール本体')}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center rounded bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400 px-1.5 py-0.5 text-[10px] font-medium shrink-0">
      {t('Core', '重要データ')}
    </span>
  );
}

function PathCopyButton({ pathText }: { pathText: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        if (await copyToClipboard(pathText)) {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        }
      }}
      className="p-1 rounded hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer shrink-0"
      title={t('Copy path', 'パスをコピー')}
    >
      {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
    </button>
  );
}

function PolicySnippet({ label, code }: { label: string; code: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  return (
    <div className="pt-1">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1 text-[10px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
      >
        {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        <span>{label}</span>
      </button>
      {open && (
        <div className="relative mt-1 rounded bg-slate-900 text-slate-100 p-2 text-[10px] font-mono">
          <button
            type="button"
            onClick={async () => {
              if (await copyToClipboard(code)) {
                setCopied(true);
                setTimeout(() => setCopied(false), 1200);
              }
            }}
            className="absolute right-1.5 top-1.5 rounded bg-slate-800 px-1.5 py-0.5 text-[9px] text-slate-200 hover:bg-slate-700 cursor-pointer"
          >
            {copied ? t('Copied', 'コピー済') : t('Copy', 'コピー')}
          </button>
          <pre className="whitespace-pre-wrap pr-12">{code}</pre>
        </div>
      )}
    </div>
  );
}

export function DiskUsageView({
  refreshToken,
  onOpenSession,
  onViewExpiring,
}: {
  refreshToken: number;
  onOpenSession: (sessionId: string) => void;
  onViewExpiring?: (harness?: HarnessId) => void;
}) {
  const { lang, t } = useI18n();
  const [report, setReport] = useState<DiskReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<'files' | 'dirs' | 'sessions'>('dirs');

  const load = (force = false) => {
    setLoading(true);
    setError(null);
    api
      .getDisk(force)
      .then((res) => setReport(res))
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load(false);
  }, [refreshToken]);

  if (loading && !report) {
    return (
      <div className="h-full flex items-center justify-center text-sm text-slate-400">
        {t(
          'Scanning disk usage (read-only)…',
          'ディスク使用量をスキャン中（読み取り専用）…',
        )}
      </div>
    );
  }

  if (error || !report) {
    return (
      <div className="p-6 text-sm text-red-500">
        {t('Scan error:', 'スキャンエラー:')} {error}
      </div>
    );
  }

  const maxHarnessBytes = Math.max(1, ...report.harnesses.map((h) => h.totalBytes));
  const reclaimPct = report.totalBytes > 0 ? Math.round((report.reclaimableBytes / report.totalBytes) * 100) : 0;
  const stale90Bytes = report.ageBuckets.d90to180 + report.ageBuckets.gt180d;
  const maxMonthBytes = Math.max(1, ...report.monthlyGrowth.map((m) => m.bytes));
  const recentMonths = report.monthlyGrowth.slice(-12);

  return (
    <div className="h-full overflow-y-auto p-5 max-w-6xl mx-auto w-full space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
            {t('Disk Usage & Cleanup Prep', 'ディスク使用量・削減準備レポート')}
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-2">
            <span>
              {t(
                `Read-only audit (${report.totalFiles.toLocaleString()} files / ${(report.durationMs / 1000).toFixed(1)}s) — credential files are never opened.`,
                `完全読み取り専用で集計（${report.totalFiles.toLocaleString()} ファイル / ${(report.durationMs / 1000).toFixed(1)}秒） — 認証ファイルの中身は一切読み取りません。`,
              )}
            </span>
            {report.cached && (
              <span className="inline-flex items-center gap-1 rounded bg-slate-200 dark:bg-slate-800 px-1.5 py-0.5 text-[10px] font-mono">
                <Database className="h-2.5 w-2.5" />
                {t(
                  `cached ${formatRelativeTime(report.generatedAt, lang)}`,
                  `キャッシュ ${formatRelativeTime(report.generatedAt, lang)}`,
                )}
              </span>
            )}
          </p>
        </div>
        <button
          type="button"
          onClick={() => load(true)}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          {t('Rescan', '再スキャン')}
        </button>
      </div>

      {/* Expiring sessions callout (auto-prune harnesses: Claude Code / Gemini CLI) */}
      {(report.expiringSessionsCount ?? 0) > 0 && (
        <div className="rounded-lg border border-rose-300/70 dark:border-rose-900/70 bg-rose-50/70 dark:bg-rose-950/30 px-4 py-2.5 text-xs text-rose-800 dark:text-rose-200 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Clock className="h-4 w-4 shrink-0" />
            <span>
              {t(
                `${report.expiringSessionsCount} session(s) are within 7 days of (or past) their harness auto-prune retention limit and may be deleted on next launch.`,
                `${report.expiringSessionsCount} 件のセッションが自動削除期限の7日以内（または超過）です。次回起動時に消える可能性があります。`,
              )}
            </span>
          </div>
          {onViewExpiring && (
            <button
              type="button"
              onClick={() => onViewExpiring()}
              className="rounded-md bg-rose-600 hover:bg-rose-500 text-white px-2.5 py-1 text-[11px] font-medium cursor-pointer shrink-0"
            >
              {t('View expiring sessions', '対象セッションを見る')}
            </button>
          )}
        </div>
      )}

      {/* KPI cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">
            {t('Total AI Storage', '総使用量（6ハーネス）')}
          </div>
          <div className="text-2xl font-bold mt-1">{formatBytes(report.totalBytes)}</div>
          <div className="text-[11px] text-slate-400 mt-1">
            {t(
              `${report.harnesses.filter((h) => h.detected).length} harnesses detected`,
              `${report.harnesses.filter((h) => h.detected).length} ハーネス検出`,
            )}
          </div>
        </div>
        <div className="rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/50 dark:bg-amber-950/20 p-4">
          <div className="text-xs text-amber-800 dark:text-amber-300 flex items-center gap-1">
            <Trash2 className="h-3.5 w-3.5" />
            {t('Reclaimable (Cache/Logs)', '削減候補（Cache+Logs）')}
          </div>
          <div className="text-2xl font-bold text-amber-700 dark:text-amber-300 mt-1">
            {formatBytes(report.reclaimableBytes)}
          </div>
          <div className="text-[11px] text-amber-700/80 dark:text-amber-400 mt-1">
            {t(`${reclaimPct}% of total`, `全体の ${reclaimPct}% を占有`)}
          </div>
        </div>
        <div className="rounded-xl border border-cyan-200 dark:border-cyan-900/60 bg-cyan-50/40 dark:bg-cyan-950/20 p-4">
          <div className="text-xs text-cyan-800 dark:text-cyan-300">
            {t('Reviewable (Snapshots)', '確認推奨（Snapshots/.bak）')}
          </div>
          <div className="text-2xl font-bold text-cyan-700 dark:text-cyan-300 mt-1">
            {formatBytes(report.reviewableBytes)}
          </div>
          <div className="text-[11px] text-slate-400 mt-1">
            {t('Backups & .bak builds', 'バックアップ・旧ビルド')}
          </div>
        </div>
        <div className="rounded-xl border border-fuchsia-200 dark:border-fuchsia-900/60 bg-fuchsia-50/40 dark:bg-fuchsia-950/20 p-4">
          <div className="text-xs text-fuchsia-800 dark:text-fuchsia-300 flex items-center gap-1">
            <Wrench className="h-3.5 w-3.5" />
            {t('Runtime & Extensions', 'ツール本体・拡張')}
          </div>
          <div className="text-2xl font-bold text-fuchsia-700 dark:text-fuchsia-300 mt-1">
            {formatBytes(report.runtimeBytes)}
          </div>
          <div className="text-[11px] text-slate-400 mt-1">
            {t('Binaries, Chromium, ext', '本体・同梱バイナリ')}
          </div>
        </div>
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">
            {t('Stale (>90 days)', '90日超の滞留データ')}
          </div>
          <div className="text-2xl font-bold mt-1">{formatBytes(stale90Bytes)}</div>
          <div className="text-[11px] text-slate-400 mt-1">
            {t(`>180d: ${formatBytes(report.ageBuckets.gt180d)}`, `うち180日超: ${formatBytes(report.ageBuckets.gt180d)}`)}
          </div>
        </div>
      </div>

      {/* Harness breakdown stacked bars + Retention policies */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">
            {t('By Harness & Retention Policy', 'ハーネス別・カテゴリ内訳＆リテンション方針')}
          </h3>
          <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-500 dark:text-slate-400">
            {(Object.keys(CATEGORY_META) as DiskCategory[]).map((cat) => (
              <span key={cat} className="inline-flex items-center gap-1">
                <span className={`h-2.5 w-2.5 rounded-sm ${CATEGORY_META[cat].color}`} />
                {lang === 'ja' ? CATEGORY_META[cat].ja : CATEGORY_META[cat].en}
              </span>
            ))}
          </div>
        </div>

        <div className="space-y-4">
          {report.harnesses.map((h) => {
            const barWidthPct = (h.totalBytes / maxHarnessBytes) * 100;
            const ret = h.retention;
            return (
              <div key={h.harness} className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <HarnessBadge harness={h.harness} />
                    {ret && (
                      <span
                        className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                          ret.mode === 'auto_prune'
                            ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                            : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400'
                        }`}
                      >
                        <Clock className="h-2.5 w-2.5" />
                        {ret.mode === 'auto_prune'
                          ? t(`Auto-prune ${ret.days}d`, `自動削除 ${ret.days}日`)
                          : t('Unlimited local', '無期限保持')}
                      </span>
                    )}
                    <span className="text-[11px] text-slate-400">
                      {h.totalFiles.toLocaleString()} files
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-3 font-mono text-[11px]">
                    {h.reclaimableBytes > 0 && (
                      <span className="text-amber-600 dark:text-amber-400">
                        {t('reclaim', '削減候補')} {formatBytes(h.reclaimableBytes)}
                      </span>
                    )}
                    {h.runtimeBytes > 0 && (
                      <span className="text-fuchsia-600 dark:text-fuchsia-400">
                        {t('runtime', '本体')} {formatBytes(h.runtimeBytes)}
                      </span>
                    )}
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      {formatBytes(h.totalBytes)}
                    </span>
                  </div>
                </div>
                <div className="h-4 w-full rounded bg-slate-100 dark:bg-slate-800 overflow-hidden">
                  <div
                    className="h-full flex"
                    style={{ width: `${Math.max(barWidthPct, h.totalBytes > 0 ? 1 : 0)}%` }}
                  >
                    {h.categories
                      .filter((c) => c.bytes > 0)
                      .map((c) => (
                        <div
                          key={c.category}
                          className={`${CATEGORY_META[c.category].color} h-full`}
                          style={{ width: `${(c.bytes / h.totalBytes) * 100}%` }}
                          title={`${lang === 'ja' ? CATEGORY_META[c.category].ja : CATEGORY_META[c.category].en}: ${formatBytes(c.bytes)}`}
                        />
                      ))}
                  </div>
                </div>
                {ret && (
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    {lang === 'ja' ? ret.summaryJa : ret.summaryEn}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Retention & Lifecycle Policy Matrix */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold">
              {t('Retention & Lifecycle Policies', 'リテンション（自動削除・保持）方針')}
            </h3>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-1 mt-0.5">
              <Info className="h-3 w-3 shrink-0" />
              <span>
                {t(
                  'Behavior may change across harness updates. Local settings.json values take priority; documented defaults reflect behavior verified as of 2026-12.',
                  'ハーネスの更新で仕様が変わる可能性があります。ローカル設定ファイルの値を優先表示し、未設定時は 2026-12 時点の確認済み既定値を表示します。',
                )}
              </span>
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
          {report.harnesses.map((h) => {
            const ret = h.retention;
            if (!ret) return null;
            const expCount = h.expiringCount ?? 0;
            return (
              <div
                key={h.harness}
                className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/40 p-3 space-y-2 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <HarnessBadge harness={h.harness} compact />
                  <span
                    className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                      ret.mode === 'auto_prune'
                        ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                        : 'bg-slate-200/80 text-slate-600 dark:bg-slate-800 dark:text-slate-400'
                    }`}
                  >
                    <Clock className="h-2.5 w-2.5" />
                    {ret.mode === 'auto_prune'
                      ? t(`Auto-prune ${ret.days}d${ret.maxCount ? ` / ${ret.maxCount}` : ''}`, `自動削除 ${ret.days}日${ret.maxCount ? ` / ${ret.maxCount}件` : ''}`)
                      : t('Unlimited local', '無期限保持')}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-slate-400 font-mono">
                  <span>
                    {ret.source === 'settings'
                      ? t('source: settings.json', '読取元: settings.json')
                      : ret.source === 'default'
                        ? t('source: default', '読取元: 既定値')
                        : t('source: documented', '読取元: 公式仕様')}
                  </span>
                  <span>•</span>
                  <span>{t(`verified ${ret.verifiedAt}`, `確認 ${ret.verifiedAt}`)}</span>
                </div>

                <div className="text-[11px] space-y-1 text-slate-600 dark:text-slate-300">
                  {ret.prunedItemsEn && (
                    <div>
                      <span className="font-semibold text-slate-500 dark:text-slate-400">
                        {t('Pruned: ', '自動削除対象: ')}
                      </span>
                      <span>{lang === 'ja' ? ret.prunedItemsJa : ret.prunedItemsEn}</span>
                    </div>
                  )}
                  {ret.keptItemsEn && (
                    <div>
                      <span className="font-semibold text-slate-500 dark:text-slate-400">
                        {t('Kept: ', '保持対象: ')}
                      </span>
                      <span>{lang === 'ja' ? ret.keptItemsJa : ret.keptItemsEn}</span>
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                  {expCount > 0 && onViewExpiring ? (
                    <button
                      type="button"
                      onClick={() => onViewExpiring(h.harness)}
                      className="rounded bg-rose-100 text-rose-800 dark:bg-rose-950/70 dark:text-rose-300 px-1.5 py-0.5 text-[10px] font-medium hover:bg-rose-200 dark:hover:bg-rose-900/60 cursor-pointer"
                    >
                      {t(`${expCount} expiring`, `${expCount}件 期限間近/超過`)}
                    </button>
                  ) : (
                    <span className="text-[10px] text-slate-400">
                      {t('0 expiring', '期限間近なし')}
                    </span>
                  )}
                </div>

                {ret.configSnippet && (
                  <PolicySnippet
                    label={
                      ret.mode === 'auto_prune'
                        ? t('Config snippet', '設定例を見る')
                        : t('Safe cleanup cmd', '削除コマンド例')
                    }
                    code={ret.configSnippet}
                  />
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Age distribution & Monthly growth */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4 space-y-3">
          <h3 className="text-sm font-semibold">
            {t('Age Distribution (Last Modified)', '最終更新経過（滞留）分布')}
          </h3>
          {[
            { label: t('< 30 days (active)', '30日以内（アクティブ）'), bytes: report.ageBuckets.lt30d, color: 'bg-emerald-500' },
            { label: t('30–90 days', '30〜90日'), bytes: report.ageBuckets.d30to90, color: 'bg-sky-500' },
            { label: t('90–180 days', '90〜180日'), bytes: report.ageBuckets.d90to180, color: 'bg-amber-500' },
            { label: t('> 180 days (stale)', '180日超（古い滞留）'), bytes: report.ageBuckets.gt180d, color: 'bg-rose-500' },
          ].map((row) => {
            const pct = report.totalBytes > 0 ? (row.bytes / report.totalBytes) * 100 : 0;
            return (
              <div key={row.label} className="space-y-1">
                <div className="flex justify-between text-xs">
                  <span className="text-slate-600 dark:text-slate-300">{row.label}</span>
                  <span className="font-mono">
                    {formatBytes(row.bytes)} ({pct.toFixed(0)}%)
                  </span>
                </div>
                <div className="h-2.5 rounded bg-slate-100 dark:bg-slate-800 overflow-hidden">
                  <div className={`h-full ${row.color}`} style={{ width: `${pct}%` }} />
                </div>
              </div>
            );
          })}
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4 space-y-3">
          <h3 className="text-sm font-semibold">
            {t('Monthly Storage Additions (Last 12 Months)', '月別データ追加量（直近12ヶ月）')}
          </h3>
          {recentMonths.length === 0 ? (
            <div className="text-xs text-slate-400">{t('No data.', 'データがありません。')}</div>
          ) : (
            <div className="h-36 flex items-end gap-1.5 pt-4">
              {recentMonths.map((m) => {
                const hPct = Math.max(4, (m.bytes / maxMonthBytes) * 100);
                return (
                  <div key={m.month} className="flex-1 flex flex-col items-center gap-1 h-full justify-end">
                    <div
                      className="w-full rounded-t bg-indigo-500/85 hover:bg-indigo-400 transition-colors"
                      style={{ height: `${hPct}%` }}
                      title={`${m.month}: ${formatBytes(m.bytes)} (${m.fileCount} files / cumulative ${formatBytes(m.cumulativeBytes)})`}
                    />
                    <span className="text-[9px] font-mono text-slate-400 -rotate-45 origin-top-left mt-1 whitespace-nowrap">
                      {m.month.slice(2)}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Top Directories / Files / Sessions */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 overflow-hidden">
        <div className="border-b border-slate-200 dark:border-slate-800 px-4 py-2.5 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setTab('dirs')}
            className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer ${
              tab === 'dirs' ? 'bg-indigo-600 text-white' : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            {t(`Largest Folders Top ${report.topDirectories.length}`, `大容量フォルダ Top ${report.topDirectories.length}`)}
          </button>
          <button
            type="button"
            onClick={() => setTab('files')}
            className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer ${
              tab === 'files' ? 'bg-indigo-600 text-white' : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            {t(`Largest Files Top ${report.topFiles.length}`, `大容量ファイル Top ${report.topFiles.length}`)}
          </button>
          <button
            type="button"
            onClick={() => setTab('sessions')}
            className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer ${
              tab === 'sessions' ? 'bg-indigo-600 text-white' : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            {t(`Largest Sessions Top ${report.largestSessions?.length ?? 0}`, `大容量セッション Top ${report.largestSessions?.length ?? 0}`)}
          </button>
        </div>

        <div className="divide-y divide-slate-200/70 dark:divide-slate-800/70 max-h-96 overflow-y-auto">
          {tab === 'dirs' &&
            report.topDirectories.map((d) => (
              <div key={d.path} className="flex items-center gap-2.5 px-4 py-2 text-xs hover:bg-slate-50 dark:hover:bg-slate-800/40">
                <span className="font-mono font-semibold w-20 text-right shrink-0">{formatBytes(d.bytes)}</span>
                <SafetyBadge safety={d.safety} />
                <HarnessBadge harness={d.harness} compact />
                <span className="font-mono text-[11px] text-slate-600 dark:text-slate-300 truncate flex-1" title={d.path}>
                  {d.path}
                </span>
                <span className="text-[10px] text-slate-400 shrink-0">{d.fileCount} files</span>
                <PathCopyButton pathText={d.path} />
              </div>
            ))}

          {tab === 'files' &&
            report.topFiles.map((f) => (
              <div key={f.path} className="flex items-center gap-2.5 px-4 py-2 text-xs hover:bg-slate-50 dark:hover:bg-slate-800/40">
                <span className="font-mono font-semibold w-20 text-right shrink-0">{formatBytes(f.bytes)}</span>
                <SafetyBadge safety={f.safety} />
                <HarnessBadge harness={f.harness} compact />
                <span className="font-mono text-[11px] text-slate-600 dark:text-slate-300 truncate flex-1" title={f.path}>
                  {f.path}
                </span>
                <span className="text-[10px] text-slate-400 shrink-0">{formatRelativeTime(f.mtimeMs, lang)}</span>
                <PathCopyButton pathText={f.path} />
              </div>
            ))}

          {tab === 'sessions' &&
            (report.largestSessions ?? []).map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => onOpenSession(s.id)}
                className="w-full flex items-center gap-2.5 px-4 py-2 text-xs text-left hover:bg-slate-50 dark:hover:bg-slate-800/40 cursor-pointer"
              >
                <span className="font-mono font-semibold w-20 text-right shrink-0">{formatBytes(s.storageBytes)}</span>
                <HarnessBadge harness={s.harness} variant={s.variant} compact />
                <span className="truncate flex-1 text-slate-800 dark:text-slate-200">{s.title}</span>
                {s.projectName && <span className="text-[11px] text-indigo-500 shrink-0">{s.projectName}</span>}
                <span className="text-[10px] text-slate-400 shrink-0">{formatRelativeTime(s.updatedAt, lang)}</span>
              </button>
            ))}
        </div>
      </div>

      {report.warnings.length > 0 && (
        <div className="rounded-lg border border-amber-300/60 dark:border-amber-900/60 bg-amber-50/40 dark:bg-amber-950/20 px-4 py-2.5 text-xs text-amber-800 dark:text-amber-300 flex items-center gap-2">
          <ShieldAlert className="h-4 w-4 shrink-0" />
          <span>
            {t(
              `Skipped unreadable entries (permissions/locks): ${report.warnings.length}`,
              `権限やロックによりスキップした項目: ${report.warnings.length} 件`,
            )}
          </span>
        </div>
      )}
    </div>
  );
}
