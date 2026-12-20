import { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  AlertCircle,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Download,
  FolderOpen,
  GitBranch,
  HardDrive,
  Terminal,
  Wrench,
} from 'lucide-react';
import type { NormalizedMessage, SessionDetail, ToolCallRecord } from '../api/client.js';
import { api } from '../api/client.js';
import { useI18n } from '../i18n.js';
import { copyToClipboard, formatBytes, formatDateTime, formatExpiryLabel } from '../lib/format.js';
import { HarnessBadge } from './HarnessBadge.js';

function CopyButton({ text, label }: { text: string; label: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        if (await copyToClipboard(text)) {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }
      }}
      className="inline-flex items-center gap-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-2 py-1 text-[11px] text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors cursor-pointer"
      title={text}
    >
      {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
      <span>{copied ? t('Copied', 'コピー済') : label}</span>
    </button>
  );
}

function ToolCallCard({ tc }: { tc: ToolCallRecord }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-md border border-slate-200 dark:border-slate-700/80 bg-slate-50 dark:bg-slate-900/70 text-xs overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800/80 cursor-pointer"
      >
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        )}
        <Wrench className="h-3 w-3 shrink-0 text-indigo-500" />
        <span className="font-mono font-medium text-slate-800 dark:text-slate-200 truncate">
          {tc.name}
        </span>
        {tc.isError && (
          <span className="inline-flex items-center gap-0.5 rounded bg-red-100 dark:bg-red-950/60 px-1.5 py-0.5 text-[10px] text-red-700 dark:text-red-300">
            <AlertCircle className="h-2.5 w-2.5" /> Error
          </span>
        )}
        {tc.output && !open && (
          <span className="ml-auto text-[10px] text-slate-400">
            {t('has output', '結果あり')}
          </span>
        )}
      </button>
      {open && (
        <div className="border-t border-slate-200 dark:border-slate-800 p-2.5 space-y-2">
          {tc.input && (
            <div>
              <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-400 mb-1">
                Input
              </div>
              <pre className="whitespace-pre-wrap break-all rounded bg-slate-100 dark:bg-slate-950 p-2 text-[11px] font-mono max-h-60 overflow-auto">
                {tc.input}
              </pre>
            </div>
          )}
          {tc.output && (
            <div>
              <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-400 mb-1">
                Output
              </div>
              <pre className="whitespace-pre-wrap break-all rounded bg-slate-100 dark:bg-slate-950 p-2 text-[11px] font-mono max-h-72 overflow-auto">
                {tc.output}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ThinkingBlock({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-md border border-amber-200/80 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/20 text-xs overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center gap-1.5 px-2.5 py-1.5 text-left text-amber-800 dark:text-amber-300 hover:bg-amber-100/60 dark:hover:bg-amber-900/30 cursor-pointer"
      >
        {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        <Brain className="h-3 w-3" />
        <span className="font-medium">Thinking ({text.length} chars)</span>
      </button>
      {open && (
        <div className="border-t border-amber-200/70 dark:border-amber-900/50 px-3 py-2 text-slate-700 dark:text-slate-300 whitespace-pre-wrap font-mono text-[11px] max-h-72 overflow-auto">
          {text}
        </div>
      )}
    </div>
  );
}

export function ConversationViewer({
  sessionId,
  highlightSeq,
}: {
  sessionId: string | null;
  highlightSeq?: number | null;
}) {
  const { lang, t } = useI18n();
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showSystem, setShowSystem] = useState(false);
  const highlightRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!sessionId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .getSessionDetail(sessionId)
      .then((res) => {
        if (!cancelled) setDetail(res);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  useEffect(() => {
    if (detail && highlightSeq != null && highlightSeq >= 0 && highlightRef.current) {
      highlightRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [detail, highlightSeq]);

  if (!sessionId) {
    return (
      <div className="h-full flex items-center justify-center text-slate-400 text-sm p-6 text-center">
        {t(
          'Select a session from the list to inspect its transcript.',
          '左の一覧からセッションを選択すると、ここに会話内容が表示されます。',
        )}
      </div>
    );
  }

  if (loading) {
    return (
      <div className="h-full flex items-center justify-center text-slate-400 text-sm">
        {t('Loading…', '読み込み中…')}
      </div>
    );
  }

  if (error || !detail) {
    return (
      <div className="p-6 text-sm text-red-500">
        {t('Failed to load session:', 'セッションの読み込みに失敗しました:')} {error ?? 'Not found'}
      </div>
    );
  }

  const s = detail.session;
  const expiry = formatExpiryLabel(s.expiresAt, lang);
  const visibleMessages: NormalizedMessage[] = showSystem
    ? detail.messages
    : detail.messages.filter((m) => m.role !== 'system');

  return (
    <div className="h-full flex flex-col overflow-hidden bg-white dark:bg-slate-950">
      {/* Header */}
      <div className="shrink-0 border-b border-slate-200 dark:border-slate-800 px-5 py-3.5 bg-slate-50/70 dark:bg-slate-900/50 space-y-2">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2 mb-1">
              <HarnessBadge harness={s.harness} variant={s.variant} />
              {expiry && (
                <span
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                    expiry.urgent
                      ? 'bg-rose-100 text-rose-800 border-rose-200 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800/60'
                      : 'bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/60'
                  }`}
                >
                  <Clock className="h-2.5 w-2.5" />
                  {expiry.label}
                </span>
              )}
              {s.model && (
                <span className="rounded bg-slate-200/80 dark:bg-slate-800 px-1.5 py-0.5 text-[11px] font-mono text-slate-700 dark:text-slate-300">
                  {s.model}
                </span>
              )}
              {s.gitBranch && (
                <span className="inline-flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400 font-mono">
                  <GitBranch className="h-3 w-3" /> {s.gitBranch}
                </span>
              )}
            </div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 break-words">
              {s.title}
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <a
              href={api.getSessionExportUrl(s.id)}
              className="inline-flex items-center gap-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-2 py-1 text-[11px] text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
              title={t('Download as Markdown', 'Markdown形式でダウンロード')}
            >
              <Download className="h-3 w-3" />
              <span>{t('Export .md', '.md保存')}</span>
            </a>
            {s.resumeCommand && (
              <CopyButton text={s.resumeCommand} label={t('Resume cmd', '再開コマンド')} />
            )}
            <CopyButton text={s.sourcePath} label={t('Source path', '元パス')} />
            {s.projectPath && (
              <CopyButton text={s.projectPath} label={t('Project path', 'PJパス')} />
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400">
          {s.projectPath && (
            <span className="inline-flex items-center gap-1 truncate max-w-md" title={s.projectPath}>
              <FolderOpen className="h-3 w-3 shrink-0" />
              <span className="truncate font-mono">{s.projectPath}</span>
            </span>
          )}
          <span className="inline-flex items-center gap-1">
            <HardDrive className="h-3 w-3" /> {formatBytes(s.storageBytes)}
          </span>
          <span>
            {t('Updated:', '更新:')} {formatDateTime(s.updatedAt, lang)}
          </span>
          <span>{s.messageCount} msgs</span>
          {(s.inputTokens || s.outputTokens) && (
            <span className="font-mono">
              tokens: {(s.inputTokens ?? 0).toLocaleString()} in / {(s.outputTokens ?? 0).toLocaleString()} out
            </span>
          )}
          {s.estimatedCostUsd != null && s.estimatedCostUsd > 0 && (
            <span className="font-mono">${s.estimatedCostUsd.toFixed(4)}</span>
          )}
          <label className="ml-auto inline-flex items-center gap-1 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={showSystem}
              onChange={(e) => setShowSystem(e.target.checked)}
              className="rounded border-slate-300"
            />
            <span>{t('Show system', 'system表示')}</span>
          </label>
        </div>

        {s.resumeCommand && (
          <div className="flex items-center gap-1.5 text-[11px] font-mono text-slate-500 dark:text-slate-400 bg-slate-100 dark:bg-slate-900 rounded px-2 py-1">
            <Terminal className="h-3 w-3 shrink-0" />
            <span className="truncate">{s.resumeCommand}</span>
          </div>
        )}
      </div>

      {/* Messages */}
      <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
        {visibleMessages.length === 0 ? (
          <div className="text-sm text-slate-400 italic py-8 text-center">
            {t(
              'No message body stored (metadata/summary only).',
              'メッセージ本文がありません（メタデータ・サマリーのみ保持されているセッションです）。',
            )}
          </div>
        ) : (
          visibleMessages.map((m) => {
            const isHighlighted = highlightSeq != null && m.seq === highlightSeq;
            const roleStyles =
              m.role === 'user'
                ? 'bg-sky-50/70 dark:bg-sky-950/25 border-sky-200/80 dark:border-sky-900/60'
                : m.role === 'assistant'
                  ? 'bg-slate-50 dark:bg-slate-900/70 border-slate-200 dark:border-slate-800'
                  : 'bg-slate-100/80 dark:bg-slate-900/40 border-slate-200/70 dark:border-slate-800/70';

            return (
              <div
                key={m.seq}
                ref={isHighlighted ? highlightRef : undefined}
                className={`rounded-lg border p-3.5 space-y-2 transition-shadow ${roleStyles} ${
                  isHighlighted ? 'ring-2 ring-amber-400 dark:ring-amber-500' : ''
                }`}
              >
                <div className="flex items-center gap-2 text-[11px]">
                  <span
                    className={`font-semibold uppercase tracking-wide ${
                      m.role === 'user'
                        ? 'text-sky-700 dark:text-sky-300'
                        : m.role === 'assistant'
                          ? 'text-emerald-700 dark:text-emerald-300'
                          : 'text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    {m.role}
                  </span>
                  <span className="text-slate-400 font-mono">#{m.seq}</span>
                  {m.model && <span className="text-slate-400 font-mono">{m.model}</span>}
                  {m.timestamp && (
                    <span className="ml-auto text-slate-400">{formatDateTime(m.timestamp, lang)}</span>
                  )}
                </div>

                {m.thinking && <ThinkingBlock text={m.thinking} />}

                {m.content && (
                  <div className="markdown-body text-sm text-slate-800 dark:text-slate-100 leading-relaxed break-words [&_pre]:bg-slate-900 [&_pre]:text-slate-100 [&_code:not(pre_code)]:bg-slate-200/80 dark:[&_code:not(pre_code)]:bg-slate-800">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{m.content}</ReactMarkdown>
                  </div>
                )}

                {m.toolCalls && m.toolCalls.length > 0 && (
                  <div className="space-y-1.5 pt-1">
                    {m.toolCalls.map((tc, i) => (
                      <ToolCallCard key={tc.id ?? i} tc={tc} />
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
