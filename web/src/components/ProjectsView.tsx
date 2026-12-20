import { useEffect, useState } from 'react';
import { FolderGit2, HardDrive, MessageSquare, Search } from 'lucide-react';
import type { ProjectDetail, ProjectSummary } from '../api/client.js';
import { api } from '../api/client.js';
import { useI18n } from '../i18n.js';
import { formatBytes, formatRelativeTime } from '../lib/format.js';
import { ConversationViewer } from './ConversationViewer.js';
import { HarnessBadge } from './HarnessBadge.js';

export function ProjectsView({
  refreshToken,
  onSelectSession,
}: {
  refreshToken: number;
  onSelectSession?: (sessionId: string) => void;
}) {
  const { lang, t } = useI18n();
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [sort, setSort] = useState<'updated' | 'size' | 'sessions' | 'name'>('updated');
  const [q, setQ] = useState('');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api
      .getProjects({ sort, q })
      .then((res) => {
        if (cancelled) return;
        setProjects(res.projects);
        if (!selectedKey && res.projects.length > 0) {
          setSelectedKey(res.projects[0].projectKey);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sort, q, refreshToken]);

  useEffect(() => {
    if (!selectedKey) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    api.getProjectDetail(selectedKey).then((res) => {
      if (cancelled) return;
      setDetail(res);
      if (res.sessions.length > 0) {
        setActiveSessionId(res.sessions[0].id);
      } else {
        setActiveSessionId(null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [selectedKey, refreshToken]);

  return (
    <div className="h-full grid grid-cols-1 lg:grid-cols-12 overflow-hidden">
      {/* Left: Project list */}
      <div className="lg:col-span-3 border-r border-slate-200 dark:border-slate-800 flex flex-col overflow-hidden bg-slate-50/40 dark:bg-slate-900/30">
        <div className="shrink-0 p-3 border-b border-slate-200 dark:border-slate-800 space-y-2">
          <div className="relative">
            <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-2.5" />
            <input
              type="text"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t('Filter projects…', '開発対象を絞り込み…')}
              className="w-full rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 pl-8 pr-3 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
          </div>
          <div className="flex items-center justify-between text-[11px] text-slate-500">
            <span>{t(`${projects.length} projects`, `${projects.length} プロジェクト`)}</span>
            <select
              value={sort}
              onChange={(e) => setSort(e.target.value as typeof sort)}
              className="rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-1.5 py-0.5 text-[11px]"
            >
              <option value="updated">{t('Last updated', '更新日時順')}</option>
              <option value="size">{t('Size', '容量順')}</option>
              <option value="sessions">{t('Sessions', 'セッション数順')}</option>
              <option value="name">{t('Name', '名前順')}</option>
            </select>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-slate-200/70 dark:divide-slate-800/70">
          {loading ? (
            <div className="p-4 text-xs text-slate-400">{t('Loading…', '読み込み中…')}</div>
          ) : projects.length === 0 ? (
            <div className="p-4 text-xs text-slate-400">
              {t('No matching projects.', '該当するプロジェクトがありません。')}
            </div>
          ) : (
            projects.map((p) => {
              const active = p.projectKey === selectedKey;
              return (
                <button
                  key={p.projectKey}
                  type="button"
                  onClick={() => setSelectedKey(p.projectKey)}
                  className={`w-full text-left p-3 space-y-1.5 transition-colors cursor-pointer ${
                    active
                      ? 'bg-indigo-50/90 dark:bg-indigo-950/40 border-l-2 border-indigo-500'
                      : 'hover:bg-slate-100/80 dark:hover:bg-slate-800/40'
                  }`}
                >
                  <div className="flex items-center gap-1.5">
                    <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-indigo-500" />
                    <span className="font-medium text-xs text-slate-900 dark:text-slate-100 truncate">
                      {p.name}
                    </span>
                  </div>
                  {p.primaryPath && (
                    <div className="text-[10px] font-mono text-slate-400 truncate">
                      {p.primaryPath}
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-1">
                    {p.harnesses.map((h) => (
                      <HarnessBadge key={h} harness={h} compact />
                    ))}
                  </div>
                  <div className="flex items-center gap-3 text-[11px] text-slate-500 dark:text-slate-400">
                    <span className="inline-flex items-center gap-1">
                      <MessageSquare className="h-3 w-3" /> {p.sessionCount}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <HardDrive className="h-3 w-3" /> {formatBytes(p.totalStorageBytes)}
                    </span>
                    <span className="ml-auto">{formatRelativeTime(p.latestAt, lang)}</span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Middle: Unified cross-harness timeline for selected project */}
      <div className="lg:col-span-3 border-r border-slate-200 dark:border-slate-800 flex flex-col overflow-hidden">
        {detail ? (
          <>
            <div className="shrink-0 p-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40 space-y-1">
              <div className="font-semibold text-sm text-slate-900 dark:text-slate-100 truncate">
                {detail.project.name}
              </div>
              <div className="text-[11px] text-slate-500 flex flex-wrap items-center gap-2">
                <span>
                  {t(
                    `${detail.project.sessionCount} sessions`,
                    `${detail.project.sessionCount} セッション`,
                  )}
                </span>
                <span>•</span>
                <span>{formatBytes(detail.project.totalStorageBytes)}</span>
              </div>
            </div>
            <div className="flex-1 overflow-y-auto divide-y divide-slate-200/70 dark:divide-slate-800/70">
              {detail.sessions.map((s) => {
                const isSelected = s.id === activeSessionId;
                return (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => {
                      setActiveSessionId(s.id);
                      onSelectSession?.(s.id);
                    }}
                    className={`w-full text-left p-3 space-y-1 cursor-pointer transition-colors ${
                      isSelected
                        ? 'bg-indigo-50/80 dark:bg-indigo-950/35'
                        : 'hover:bg-slate-100/70 dark:hover:bg-slate-800/40'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <HarnessBadge harness={s.harness} variant={s.variant} compact />
                      <span className="text-[10px] text-slate-400">
                        {formatRelativeTime(s.updatedAt, lang)}
                      </span>
                    </div>
                    <div className="text-xs font-medium text-slate-900 dark:text-slate-100 line-clamp-2">
                      {s.title}
                    </div>
                    <div className="text-[10px] text-slate-400 flex items-center gap-2">
                      <span>{s.messageCount} msgs</span>
                      <span>{formatBytes(s.storageBytes)}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          </>
        ) : (
          <div className="p-4 text-xs text-slate-400">
            {t('Select a project from the list.', '左のリストから開発対象を選択してください。')}
          </div>
        )}
      </div>

      {/* Right: Conversation viewer */}
      <div className="lg:col-span-6 overflow-hidden">
        <ConversationViewer sessionId={activeSessionId} />
      </div>
    </div>
  );
}
