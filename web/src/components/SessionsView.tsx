import { useEffect, useState } from 'react';
import { Clock, HardDrive, MessageSquare, Search } from 'lucide-react';
import type { HarnessId, NormalizedSession } from '../api/client.js';
import { api } from '../api/client.js';
import { useI18n } from '../i18n.js';
import { formatBytes, formatExpiryLabel, formatRelativeTime, getAgeInfo } from '../lib/format.js';
import { ConversationViewer } from './ConversationViewer.js';
import { HARNESS_META, HarnessBadge } from './HarnessBadge.js';

const ALL_HARNESSES: HarnessId[] = [
  'claude',
  'codex',
  'antigravity',
  'gemini-cli',
  'cursor',
  'hermes',
];

export function SessionsView({
  refreshToken,
  selectedSessionId,
  highlightSeq,
  onSelectSession,
  initialHarness,
  initialExpiringOnly,
}: {
  refreshToken: number;
  selectedSessionId: string | null;
  highlightSeq?: number | null;
  onSelectSession: (id: string) => void;
  initialHarness?: HarnessId | null;
  initialExpiringOnly?: boolean;
}) {
  const { lang, t } = useI18n();
  const [sessions, setSessions] = useState<NormalizedSession[]>([]);
  const [total, setTotal] = useState(0);
  const [harnessFilter, setHarnessFilter] = useState<HarnessId | ''>(initialHarness ?? '');
  const [expiringOnly, setExpiringOnly] = useState<boolean>(Boolean(initialExpiringOnly));
  const [sort, setSort] = useState<'updated' | 'created' | 'size' | 'messages' | 'expires'>(
    initialExpiringOnly ? 'expires' : 'updated',
  );
  const [q, setQ] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (initialHarness !== undefined) {
      setHarnessFilter(initialHarness ?? '');
    }
  }, [initialHarness]);

  useEffect(() => {
    if (initialExpiringOnly !== undefined) {
      setExpiringOnly(Boolean(initialExpiringOnly));
      if (initialExpiringOnly) setSort('expires');
    }
  }, [initialExpiringOnly]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api
      .getSessions({
        harness: harnessFilter || undefined,
        expiring: expiringOnly,
        sort,
        order: expiringOnly && sort === 'expires' ? 'asc' : 'desc',
        q: q || undefined,
        limit: 120,
      })
      .then((res) => {
        if (cancelled) return;
        setSessions(res.sessions);
        setTotal(res.total);
        if (!selectedSessionId && res.sessions.length > 0) {
          onSelectSession(res.sessions[0].id);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [harnessFilter, expiringOnly, sort, q, refreshToken]);

  return (
    <div className="h-full grid grid-cols-1 lg:grid-cols-12 overflow-hidden">
      {/* Left list */}
      <div className="lg:col-span-4 border-r border-slate-200 dark:border-slate-800 flex flex-col overflow-hidden bg-slate-50/40 dark:bg-slate-900/30">
        <div className="shrink-0 p-3 border-b border-slate-200 dark:border-slate-800 space-y-2">
          <div className="relative">
            <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-2.5" />
            <input
              type="text"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t('Filter by title or project…', 'タイトル・プロジェクト名で絞り込み…')}
              className="w-full rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 pl-8 pr-3 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
          </div>

          <div className="flex flex-wrap gap-1">
            <button
              type="button"
              onClick={() => setHarnessFilter('')}
              className={`rounded-full px-2 py-0.5 text-[11px] border cursor-pointer ${
                harnessFilter === ''
                  ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900'
                  : 'border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              {t('All', 'すべて')}
            </button>
            {ALL_HARNESSES.map((h) => (
              <button
                key={h}
                type="button"
                onClick={() => setHarnessFilter(harnessFilter === h ? '' : h)}
                className={`rounded-full px-2 py-0.5 text-[11px] border cursor-pointer ${
                  harnessFilter === h
                    ? 'bg-indigo-600 text-white border-indigo-600'
                    : 'border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                {HARNESS_META[h].short}
              </button>
            ))}
            <button
              type="button"
              onClick={() => {
                const next = !expiringOnly;
                setExpiringOnly(next);
                if (next) setSort('expires');
                else if (sort === 'expires') setSort('updated');
              }}
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] border cursor-pointer ${
                expiringOnly
                  ? 'bg-rose-600 text-white border-rose-600'
                  : 'border-rose-300 dark:border-rose-900/70 text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/40'
              }`}
            >
              <Clock className="h-2.5 w-2.5" />
              {t('Expiring', '期限間近')}
            </button>
          </div>

          <div className="flex items-center justify-between text-[11px] text-slate-500">
            <span>{t(`${total} sessions`, `${total} セッション`)}</span>
            <select
              value={sort}
              onChange={(e) => setSort(e.target.value as typeof sort)}
              className="rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-1.5 py-0.5 text-[11px]"
            >
              <option value="updated">{t('Last updated', '更新日時順')}</option>
              <option value="created">{t('Created', '作成日時順')}</option>
              <option value="size">{t('Size', 'サイズ順')}</option>
              <option value="messages">{t('Messages', 'メッセージ数順')}</option>
              <option value="expires">{t('Expiration', '自動削除期限順')}</option>
            </select>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-slate-200/70 dark:divide-slate-800/70">
          {loading ? (
            <div className="p-4 text-xs text-slate-400">{t('Loading…', '読み込み中…')}</div>
          ) : sessions.length === 0 ? (
            <div className="p-4 text-xs text-slate-400">
              {t('No sessions found.', 'セッションが見つかりません。')}
            </div>
          ) : (
            sessions.map((s) => {
              const active = s.id === selectedSessionId;
              const expiry = formatExpiryLabel(s.expiresAt, lang);
              const age = getAgeInfo(s.updatedAt, lang);
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => onSelectSession(s.id)}
                  className={`w-full text-left p-3 space-y-1.5 transition-colors cursor-pointer ${
                    active
                      ? 'bg-indigo-50/90 dark:bg-indigo-950/40 border-l-2 border-indigo-500'
                      : 'hover:bg-slate-100/80 dark:hover:bg-slate-800/40'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1 min-w-0">
                      <HarnessBadge harness={s.harness} variant={s.variant} compact />
                      {expiry && (
                        <span
                          className={`inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[9px] font-medium shrink-0 ${
                            expiry.urgent
                              ? 'bg-rose-100 text-rose-700 dark:bg-rose-950/70 dark:text-rose-300'
                              : 'bg-amber-100 text-amber-700 dark:bg-amber-950/70 dark:text-amber-300'
                          }`}
                          title={expiry.label}
                        >
                          <Clock className="h-2.5 w-2.5" />
                        </span>
                      )}
                    </div>
                    <span className="inline-flex items-center gap-1 text-[10px] text-slate-400 shrink-0">
                      {age && <span className={`h-1.5 w-1.5 rounded-full ${age.barColor}`} />}
                      <span>{formatRelativeTime(s.updatedAt, lang)}</span>
                    </span>
                  </div>
                  <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 line-clamp-2">
                    {s.title}
                  </div>
                  {s.preview && s.preview !== s.title && (
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 line-clamp-2">
                      {s.preview}
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-slate-400">
                    {s.projectName && (
                      <span className="text-indigo-600 dark:text-indigo-400 font-medium truncate max-w-[140px]">
                        {s.projectName}
                      </span>
                    )}
                    <span className="inline-flex items-center gap-0.5">
                      <MessageSquare className="h-2.5 w-2.5" /> {s.messageCount}
                    </span>
                    <span className="inline-flex items-center gap-0.5">
                      <HardDrive className="h-2.5 w-2.5" /> {formatBytes(s.storageBytes)}
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Right detail */}
      <div className="lg:col-span-8 overflow-hidden">
        <ConversationViewer sessionId={selectedSessionId} highlightSeq={highlightSeq} />
      </div>
    </div>
  );
}
