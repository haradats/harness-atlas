import { useEffect, useRef, useState } from 'react';
import { Search as SearchIcon } from 'lucide-react';
import type { HarnessId, SearchHit, SearchResult } from '../api/client.js';
import { api } from '../api/client.js';
import { useI18n } from '../i18n.js';
import { formatBytes, formatRelativeTime } from '../lib/format.js';
import { HARNESS_META, HarnessBadge } from './HarnessBadge.js';

function HighlightedSnippet({ snippet }: { snippet: string }) {
  const parts = snippet.split(/(\[\[MATCH\]\][\s\S]*?\[\[\/MATCH\]\])/g);
  return (
    <span>
      {parts.map((part, i) => {
        if (part.startsWith('[[MATCH]]') && part.endsWith('[[/MATCH]]')) {
          return (
            <mark
              key={i}
              className="rounded bg-amber-200 dark:bg-amber-700/70 text-slate-900 dark:text-amber-50 px-0.5 font-medium"
            >
              {part.slice(9, -10)}
            </mark>
          );
        }
        return <span key={i}>{part}</span>;
      })}
    </span>
  );
}

const HARNESSES: HarnessId[] = [
  'claude',
  'codex',
  'antigravity',
  'gemini-cli',
  'cursor',
  'hermes',
];

export function SearchView({
  onOpenHit,
  focusSignal,
}: {
  onOpenHit: (hit: SearchHit) => void;
  focusSignal: number;
}) {
  const { lang, t } = useI18n();
  const [query, setQuery] = useState('');
  const [harness, setHarness] = useState<HarnessId | ''>('');
  const [role, setRole] = useState('all');
  const [result, setResult] = useState<SearchResult | null>(null);
  const [loading, setLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, [focusSignal]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setResult(null);
      return;
    }
    const timer = setTimeout(() => {
      setLoading(true);
      api
        .search({
          q: trimmed,
          harness: harness || undefined,
          role,
          limit: 60,
        })
        .then((res) => setResult(res))
        .finally(() => setLoading(false));
    }, 180);
    return () => clearTimeout(timer);
  }, [query, harness, role]);

  return (
    <div className="h-full flex flex-col overflow-hidden p-5 max-w-5xl mx-auto w-full space-y-4">
      <div className="shrink-0 space-y-3">
        <div className="relative">
          <SearchIcon className="h-4 w-4 text-slate-400 absolute left-3.5 top-3" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t(
              'Search across all harnesses (English, Japanese/CJK, short terms)…',
              '全ハーネスの会話を横断検索（日本語・英語、短語もOK）…',
            )}
            className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 pl-10 pr-4 py-2.5 text-sm shadow-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <select
            value={harness}
            onChange={(e) => setHarness(e.target.value as HarnessId | '')}
            className="rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1"
          >
            <option value="">{t('All harnesses', 'すべてのハーネス')}</option>
            {HARNESSES.map((h) => (
              <option key={h} value={h}>
                {HARNESS_META[h].label}
              </option>
            ))}
          </select>

          <select
            value={role}
            onChange={(e) => setRole(e.target.value)}
            className="rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1"
          >
            <option value="all">{t('All roles', 'すべてのロール')}</option>
            <option value="user">{t('User only', 'User のみ')}</option>
            <option value="assistant">{t('Assistant only', 'Assistant のみ')}</option>
            <option value="tool">{t('Tool only', 'Tool のみ')}</option>
          </select>

          {result && (
            <span className="ml-auto text-slate-500 dark:text-slate-400">
              {t(`${result.total} hit(s)`, `${result.total} 件ヒット`)}
              <span className="ml-2 rounded bg-slate-200 dark:bg-slate-800 px-1.5 py-0.5 text-[10px] font-mono">
                {result.mode === 'fts_trigram' ? 'FTS5 trigram' : 'substring'}
              </span>
            </span>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto space-y-2.5 pr-1">
        {loading && <div className="text-xs text-slate-400">{t('Searching…', '検索中…')}</div>}

        {!loading && !query.trim() && (
          <div className="rounded-lg border border-dashed border-slate-300 dark:border-slate-700 p-8 text-center text-sm text-slate-400">
            {t(
              'Enter a keyword to search across Claude Code, Codex CLI, Antigravity, Gemini CLI, Cursor, and Hermes.',
              'キーワードを入力すると、Claude Code / Codex / Antigravity / Gemini CLI / Cursor / Hermes の全履歴を横断検索します。',
            )}
          </div>
        )}

        {!loading && result && result.hits.length === 0 && (
          <div className="text-sm text-slate-400 py-8 text-center">
            {t(`No matches found for "${result.query}".`, `「${result.query}」に一致する履歴は見つかりませんでした。`)}
          </div>
        )}

        {!loading &&
          result?.hits.map((hit, idx) => (
            <button
              key={`${hit.sessionId}:${hit.messageSeq}:${idx}`}
              type="button"
              onClick={() => onOpenHit(hit)}
              className="w-full text-left rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-3.5 hover:border-indigo-400 dark:hover:border-indigo-600 transition-colors space-y-1.5 cursor-pointer"
            >
              <div className="flex flex-wrap items-center gap-2">
                <HarnessBadge harness={hit.harness} variant={hit.variant} compact />
                <span className="rounded bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 text-[10px] uppercase font-semibold text-slate-600 dark:text-slate-300">
                  {hit.role}
                </span>
                <span className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                  {hit.sessionTitle}
                </span>
                {hit.projectName && (
                  <span className="text-[11px] text-indigo-600 dark:text-indigo-400">
                    ({hit.projectName})
                  </span>
                )}
                <span className="ml-auto text-[10px] text-slate-400 whitespace-nowrap">
                  {formatBytes(hit.storageBytes)} • {formatRelativeTime(hit.timestamp, lang)}
                </span>
              </div>
              <div className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed break-words">
                <HighlightedSnippet snippet={hit.snippet} />
              </div>
            </button>
          ))}
      </div>
    </div>
  );
}
