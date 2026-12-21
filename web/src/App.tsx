import { useCallback, useEffect, useState } from 'react';
import {
  Compass,
  FolderGit2,
  HardDrive,
  Languages,
  MessageSquare,
  Moon,
  RefreshCw,
  Search,
  ShieldCheck,
  Sun,
  Trash2,
} from 'lucide-react';
import type { HarnessId, IndexStatus, SearchHit } from './api/client.js';
import { api } from './api/client.js';
import { CleanupView } from './components/CleanupView.js';
import { DiskUsageView } from './components/DiskUsageView.js';
import { HARNESS_META } from './components/HarnessBadge.js';
import { ProjectsView } from './components/ProjectsView.js';
import { SearchView } from './components/SearchView.js';
import { SessionsView } from './components/SessionsView.js';
import { useI18n } from './i18n.js';
import { formatRelativeTime } from './lib/format.js';

type Tab = 'projects' | 'sessions' | 'search' | 'disk' | 'cleanup';

export default function App() {
  const { lang, toggleLang, t } = useI18n();
  const [tab, setTab] = useState<Tab>('projects');
  const [status, setStatus] = useState<IndexStatus | null>(null);
  const [reindexing, setReindexing] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [highlightSeq, setHighlightSeq] = useState<number | null>(null);
  const [initialHarness, setInitialHarness] = useState<HarnessId | null>(null);
  const [initialExpiringOnly, setInitialExpiringOnly] = useState(false);
  const [searchFocusSignal, setSearchFocusSignal] = useState(0);
  const [dark, setDark] = useState(true);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
  }, [dark]);

  const loadStatus = useCallback(() => {
    api.getStatus().then((s) => setStatus(s)).catch(() => {});
  }, []);

  useEffect(() => {
    loadStatus();
    const timer = setInterval(() => {
      api
        .getStatus()
        .then((s) => {
          setStatus((prev) => {
            if (prev?.isIndexing && !s.isIndexing) {
              setRefreshToken((n) => n + 1);
            }
            return s;
          });
        })
        .catch(() => {});
    }, 3000);
    return () => clearInterval(timer);
  }, [loadStatus]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isInput =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.tagName === 'SELECT' ||
        target?.isContentEditable;
      if (e.key === '/' && !isInput) {
        e.preventDefault();
        setTab('search');
        setSearchFocusSignal((n) => n + 1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleReindex = async () => {
    setReindexing(true);
    try {
      const res = await api.reindex(false);
      setStatus(res.status);
      setRefreshToken((n) => n + 1);
    } finally {
      setReindexing(false);
    }
  };

  const handleOpenHit = (hit: SearchHit) => {
    setSelectedSessionId(hit.sessionId);
    setHighlightSeq(hit.messageSeq >= 0 ? hit.messageSeq : null);
    setInitialHarness(null);
    setInitialExpiringOnly(false);
    setTab('sessions');
  };

  const handleOpenSessionFromDisk = (sessionId: string) => {
    setSelectedSessionId(sessionId);
    setHighlightSeq(null);
    setInitialHarness(null);
    setInitialExpiringOnly(false);
    setTab('sessions');
  };

  const handleViewExpiring = (harness?: HarnessId) => {
    setInitialHarness(harness ?? null);
    setInitialExpiringOnly(true);
    setSelectedSessionId(null);
    setHighlightSeq(null);
    setTab('sessions');
  };

  const navItems: Array<{ id: Tab; label: string; icon: typeof FolderGit2 }> = [
    { id: 'projects', label: 'Projects', icon: FolderGit2 },
    { id: 'sessions', label: 'Sessions', icon: MessageSquare },
    { id: 'search', label: 'Search', icon: Search },
    { id: 'disk', label: 'Disk Usage', icon: HardDrive },
    { id: 'cleanup', label: 'Cleanup', icon: Trash2 },
  ];

  const isBusy = reindexing || Boolean(status?.isIndexing);
  const allowCleanup = Boolean(status?.allowCleanup);

  return (
    <div className="h-screen flex flex-col overflow-hidden bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      {/* Top bar */}
      <header className="shrink-0 h-12 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <Compass className="h-5 w-5 text-indigo-500" />
          <span className="font-bold tracking-tight text-sm">harness-atlas</span>
          <span
            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${
              allowCleanup
                ? 'border-amber-300/70 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300'
                : 'border-emerald-300/70 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300'
            }`}
            title={
              allowCleanup
                ? t(
                    'Cleanup enabled: confirmed items move to OS Recycle Bin only.',
                    '削除有効モード: 確認した項目は OS のごみ箱へ移動されます。',
                  )
                : t(
                    'Read-Only mode: browse, search, audit, Dry-Run preview, and Markdown export are enabled.',
                    '読み取り専用モード: 閲覧・検索・監査・Dry-Run プレビュー・Markdown 退避が利用できます。',
                  )
            }
          >
            <ShieldCheck className="h-3 w-3" />{' '}
            {allowCleanup
              ? t('Cleanup Enabled (Recycle Bin)', '削除有効（ごみ箱のみ）')
              : t('Read-Only', '読み取り専用')}
          </span>
        </div>

        <div className="flex items-center gap-2 text-xs">
          {status && (
            <span className="hidden md:inline text-[11px] text-slate-500 dark:text-slate-400">
              {status.isIndexing
                ? t('Indexing…', 'インデックス更新中…')
                : t(
                    `${status.totalProjects} projects / ${status.totalSessions} sessions${
                      status.lastIndexedAt ? ` (${formatRelativeTime(status.lastIndexedAt, lang)})` : ''
                    }`,
                    `${status.totalProjects} PJ / ${status.totalSessions} セッション${
                      status.lastIndexedAt ? ` (${formatRelativeTime(status.lastIndexedAt, lang)})` : ''
                    }`,
                  )}
            </span>
          )}
          <button
            type="button"
            onClick={handleReindex}
            disabled={isBusy}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-2.5 py-1 text-xs hover:bg-slate-100 dark:hover:bg-slate-700 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isBusy ? 'animate-spin' : ''}`} />
            {t('Rescan', '再スキャン')}
          </button>
          <button
            type="button"
            onClick={toggleLang}
            className="inline-flex items-center gap-1 rounded-md border border-slate-300 dark:border-slate-700 px-2 py-1 text-[11px] font-medium hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            title={t('Switch language', '表示言語を切替')}
          >
            <Languages className="h-3.5 w-3.5" />
            <span>{lang === 'en' ? 'EN' : 'JA'}</span>
          </button>
          <button
            type="button"
            onClick={() => setDark((d) => !d)}
            className="p-1.5 rounded-md border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            title={t('Toggle theme', 'テーマ切替')}
          >
            {dark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
          </button>
        </div>
      </header>

      {/* Main layout */}
      <div className="flex-1 flex overflow-hidden">
        {/* Sidebar */}
        <aside className="hidden sm:flex w-48 shrink-0 border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/60 flex-col p-2.5 justify-between">
          <div className="space-y-4">
            <nav className="space-y-1">
              {navItems.map((item) => {
                const Icon = item.icon;
                const active = tab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setTab(item.id)}
                    className={`w-full flex items-center gap-2 rounded-md px-2.5 py-2 text-xs font-medium transition-colors cursor-pointer ${
                      active
                        ? 'bg-indigo-600 text-white'
                        : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    <Icon className="h-4 w-4" />
                    <span>{item.label}</span>
                    {item.id === 'search' && (
                      <kbd className={`ml-auto text-[10px] rounded px-1 ${active ? 'bg-indigo-500 text-white' : 'bg-slate-200 dark:bg-slate-800 text-slate-500'}`}>
                        /
                      </kbd>
                    )}
                  </button>
                );
              })}
            </nav>

            {status && (
              <div className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-1">
                <div className="px-2 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                  Harnesses
                </div>
                {status.detectedHarnesses.map((h) => {
                  const cnt = status.harnessCounts[h.id] ?? 0;
                  const meta = HARNESS_META[h.id];
                  return (
                    <button
                      key={h.id}
                      type="button"
                      onClick={() => {
                        setInitialHarness(h.id);
                        setInitialExpiringOnly(false);
                        setTab('sessions');
                      }}
                      className="w-full flex items-center gap-2 px-2 py-1 rounded text-xs hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                      title={h.retention ? (lang === 'ja' ? h.retention.summaryJa : h.retention.summaryEn) : undefined}
                    >
                      <span
                        className={`h-2 w-2 rounded-full ${
                          h.detected ? meta.dotClass : 'bg-slate-300 dark:bg-slate-700'
                        }`}
                      />
                      <span className="truncate text-slate-700 dark:text-slate-300">
                        {meta.short}
                      </span>
                      <span className="ml-auto font-mono text-[10px] text-slate-400">
                        {cnt}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="px-2 text-[10px] text-slate-400 leading-relaxed">
            {status?.loopbackOnly === false
              ? t('Network bind', 'ネットワーク公開')
              : t('Localhost only', 'ローカルホストのみ')}
            <br />
            {status?.bindHost ?? '127.0.0.1'}
          </div>
        </aside>

        {/* Active view */}
        <main className="flex-1 overflow-hidden">
          {tab === 'projects' && (
            <ProjectsView
              refreshToken={refreshToken}
              onSelectSession={(id) => {
                setSelectedSessionId(id);
                setHighlightSeq(null);
              }}
            />
          )}
          {tab === 'sessions' && (
            <SessionsView
              refreshToken={refreshToken}
              selectedSessionId={selectedSessionId}
              highlightSeq={highlightSeq}
              onSelectSession={(id) => {
                setSelectedSessionId(id);
                setHighlightSeq(null);
              }}
              initialHarness={initialHarness}
              initialExpiringOnly={initialExpiringOnly}
            />
          )}
          {tab === 'search' && (
            <SearchView onOpenHit={handleOpenHit} focusSignal={searchFocusSignal} />
          )}
          {tab === 'disk' && (
            <DiskUsageView
              refreshToken={refreshToken}
              onOpenSession={handleOpenSessionFromDisk}
              onViewExpiring={handleViewExpiring}
            />
          )}
          {tab === 'cleanup' && (
            <CleanupView
              refreshToken={refreshToken}
              allowCleanup={allowCleanup}
              onCleanupDone={() => {
                loadStatus();
                setRefreshToken((n) => n + 1);
              }}
            />
          )}
        </main>
      </div>
    </div>
  );
}
