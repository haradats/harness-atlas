import type { Lang } from '../i18n.js';

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return idx === 0 ? `${Math.round(val)} B` : `${val.toFixed(val >= 100 ? 0 : 1)} ${units[idx]}`;
}

export function formatRelativeTime(ms: number | undefined, lang: Lang = 'en'): string {
  if (!ms || !Number.isFinite(ms)) return '-';
  const diff = Date.now() - ms;
  const abs = Math.abs(diff);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (abs < minute) return lang === 'ja' ? '今' : 'just now';
  if (abs < hour) return lang === 'ja' ? `${Math.round(abs / minute)}分前` : `${Math.round(abs / minute)}m ago`;
  if (abs < day) return lang === 'ja' ? `${Math.round(abs / hour)}時間前` : `${Math.round(abs / hour)}h ago`;
  if (abs < 30 * day) return lang === 'ja' ? `${Math.round(abs / day)}日前` : `${Math.round(abs / day)}d ago`;
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function formatDateTime(ms: number | undefined, lang: Lang = 'en'): string {
  if (!ms || !Number.isFinite(ms)) return '-';
  const d = new Date(ms);
  return d.toLocaleString(lang === 'ja' ? 'ja-JP' : 'en-US', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatExpiryLabel(expiresAt: number | undefined, lang: Lang = 'en'): {
  urgent: boolean;
  label: string;
} | null {
  if (!expiresAt || !Number.isFinite(expiresAt)) return null;
  const remainingDays = Math.ceil((expiresAt - Date.now()) / 86_400_000);
  if (remainingDays > 7) return null;
  if (remainingDays <= 0) {
    return {
      urgent: true,
      label: lang === 'ja' ? '次回起動時に自動削除の可能性' : 'Due for auto-prune',
    };
  }
  return {
    urgent: remainingDays <= 3,
    label:
      lang === 'ja'
        ? `あと${remainingDays}日で自動削除`
        : `Auto-prunes in ${remainingDays}d`,
  };
}

export type AgeTier = 'recent' | 'aging' | 'old' | 'stale';

export function getAgeInfo(
  mtimeMs: number | undefined,
  lang: Lang = 'en',
): { tier: AgeTier; days: number; label: string; badgeClass: string; barColor: string } | null {
  if (!mtimeMs || !Number.isFinite(mtimeMs) || mtimeMs <= 0) return null;
  const days = Math.max(0, Math.floor((Date.now() - mtimeMs) / 86_400_000));
  if (days < 30) {
    return {
      tier: 'recent',
      days,
      label: days === 0 ? (lang === 'ja' ? '今日' : 'today') : lang === 'ja' ? `${days}日前` : `${days}d`,
      badgeClass: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300',
      barColor: 'bg-emerald-500',
    };
  }
  if (days < 90) {
    return {
      tier: 'aging',
      days,
      label: lang === 'ja' ? `${days}日前` : `${days}d`,
      badgeClass: 'bg-sky-100 text-sky-800 dark:bg-sky-950/60 dark:text-sky-300',
      barColor: 'bg-sky-500',
    };
  }
  if (days < 180) {
    return {
      tier: 'old',
      days,
      label: lang === 'ja' ? `${days}日前` : `${days}d`,
      badgeClass: 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300',
      barColor: 'bg-amber-500',
    };
  }
  return {
    tier: 'stale',
    days,
    label: lang === 'ja' ? `${days}日前` : `${days}d`,
    badgeClass: 'bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300',
    barColor: 'bg-rose-500',
  };
}

export function formatDateRange(oldestMs?: number, newestMs?: number): string {
  const fmtYm = (ms: number) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  };
  const fmtYmd = (ms: number) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  if (oldestMs && newestMs && oldestMs > 0 && newestMs > 0) {
    const a = fmtYm(oldestMs);
    const b = fmtYm(newestMs);
    if (a !== b) return `${a} – ${b}`;
    return fmtYmd(newestMs);
  }
  if (newestMs && newestMs > 0) return fmtYmd(newestMs);
  if (oldestMs && oldestMs > 0) return fmtYmd(oldestMs);
  return '-';
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
