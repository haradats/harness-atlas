import type { HarnessId } from '../api/client.js';

export const HARNESS_META: Record<
  HarnessId,
  { label: string; short: string; className: string; dotClass: string }
> = {
  claude: {
    label: 'Claude Code',
    short: 'Claude',
    className:
      'bg-orange-100 text-orange-800 border-orange-200 dark:bg-orange-950/60 dark:text-orange-300 dark:border-orange-800/60',
    dotClass: 'bg-orange-500',
  },
  codex: {
    label: 'Codex CLI',
    short: 'Codex',
    className:
      'bg-emerald-100 text-emerald-800 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800/60',
    dotClass: 'bg-emerald-500',
  },
  antigravity: {
    label: 'Antigravity',
    short: 'AGY',
    className:
      'bg-indigo-100 text-indigo-800 border-indigo-200 dark:bg-indigo-950/60 dark:text-indigo-300 dark:border-indigo-800/60',
    dotClass: 'bg-indigo-500',
  },
  'gemini-cli': {
    label: 'Gemini CLI',
    short: 'Gemini',
    className:
      'bg-sky-100 text-sky-800 border-sky-200 dark:bg-sky-950/60 dark:text-sky-300 dark:border-sky-800/60',
    dotClass: 'bg-sky-500',
  },
  cursor: {
    label: 'Cursor',
    short: 'Cursor',
    className:
      'bg-violet-100 text-violet-800 border-violet-200 dark:bg-violet-950/60 dark:text-violet-300 dark:border-violet-800/60',
    dotClass: 'bg-violet-500',
  },
  hermes: {
    label: 'Hermes',
    short: 'Hermes',
    className:
      'bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/60',
    dotClass: 'bg-amber-500',
  },
};

export function HarnessBadge({
  harness,
  variant,
  compact = false,
}: {
  harness: HarnessId;
  variant?: string;
  compact?: boolean;
}) {
  const meta = HARNESS_META[harness];
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${meta.className}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${meta.dotClass}`} />
      <span>{compact ? meta.short : meta.label}</span>
      {variant && variant !== 'ide' && (
        <span className="opacity-70 text-[10px]">:{variant}</span>
      )}
    </span>
  );
}
