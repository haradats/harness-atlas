export type HarnessId =
  | 'claude'
  | 'codex'
  | 'antigravity'
  | 'gemini-cli'
  | 'cursor'
  | 'hermes';

export type DiskCategory =
  | 'chats'
  | 'databases'
  | 'cache'
  | 'logs'
  | 'snapshots'
  | 'runtime'
  | 'other';
export type ReclaimSafety = 'reclaimable' | 'reviewable' | 'runtime' | 'core';

export interface RetentionPolicy {
  mode: 'auto_prune' | 'unlimited';
  days?: number;
  maxCount?: number;
  source: 'settings' | 'default' | 'documented';
  verifiedAt: string;
  configPath?: string;
  configSnippet?: string;
  cleanupCommand?: string;
  prunedItemsEn?: string;
  prunedItemsJa?: string;
  keptItemsEn?: string;
  keptItemsJa?: string;
  summaryEn: string;
  summaryJa: string;
}

export interface RetentionReport {
  verifiedAt: string;
  totalExpiring: number;
  withinDays: number;
  expiringCounts: Partial<Record<HarnessId, number>>;
  harnesses: Array<{
    harness: HarnessId;
    displayName: string;
    detected: boolean;
    expiringCount: number;
    retention: RetentionPolicy;
  }>;
}

export interface ToolCallRecord {
  id?: string;
  name: string;
  input?: string;
  output?: string;
  isError?: boolean;
}

export interface NormalizedMessage {
  seq: number;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  thinking?: string;
  toolCalls?: ToolCallRecord[];
  model?: string;
  timestamp?: number;
  tokens?: number;
}

export interface NormalizedSession {
  id: string;
  harness: HarnessId;
  sourceKind: 'local_harness' | 'browser_export' | 'external_link';
  variant?: string;
  nativeId: string;
  title: string;
  preview: string;
  projectKey?: string;
  projectPath?: string;
  projectName?: string;
  gitBranch?: string;
  model?: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  userMessageCount: number;
  assistantMessageCount: number;
  toolCallCount: number;
  inputTokens?: number;
  outputTokens?: number;
  estimatedCostUsd?: number;
  storageBytes: number;
  sourcePath: string;
  resumeCommand?: string;
  archived?: boolean;
  expiresAt?: number;
}

export interface ProjectLink {
  id: number;
  projectKey: string;
  kind: string;
  label: string;
  url: string;
  createdAt: number;
}

export interface ProjectSummary {
  projectKey: string;
  name: string;
  primaryPath?: string;
  repoUrl?: string;
  sessionCount: number;
  messageCount: number;
  totalStorageBytes: number;
  harnesses: HarnessId[];
  harnessCounts: Partial<Record<HarnessId, number>>;
  oldestAt: number;
  latestAt: number;
  linkCount: number;
}

export interface ProjectDetail {
  project: ProjectSummary;
  aliases: string[];
  links: ProjectLink[];
  sessions: NormalizedSession[];
}

export interface SessionDetail {
  session: NormalizedSession;
  messages: NormalizedMessage[];
  projectLinks: ProjectLink[];
}

export interface SearchHit {
  sessionId: string;
  harness: HarnessId;
  variant?: string;
  sessionTitle: string;
  projectKey?: string;
  projectName?: string;
  messageSeq: number;
  role: 'user' | 'assistant' | 'system' | 'tool' | 'session';
  snippet: string;
  timestamp?: number;
  score: number;
  storageBytes: number;
}

export interface SearchResult {
  query: string;
  mode: 'fts_trigram' | 'substring_fallback';
  total: number;
  hits: SearchHit[];
}

export interface AdapterWarning {
  harness: HarnessId;
  path?: string;
  message: string;
  code?: string;
}

export interface HarnessDetection {
  id: HarnessId;
  displayName: string;
  detected: boolean;
  roots: string[];
  retention?: RetentionPolicy;
}

export interface IndexStatus {
  cacheDbPath: string;
  isIndexing: boolean;
  allowCleanup?: boolean;
  csrfToken?: string;
  bindHost?: string;
  loopbackOnly?: boolean;
  lastIndexedAt?: number;
  totalSessions: number;
  totalMessages: number;
  totalProjects: number;
  totalStorageBytes: number;
  harnessCounts: Partial<Record<HarnessId, number>>;
  detectedHarnesses: HarnessDetection[];
  lastWarnings: AdapterWarning[];
}

export interface DiskAgeBuckets {
  lt30d: number;
  d30to90: number;
  d90to180: number;
  gt180d: number;
}

export interface DiskMonthlyBucket {
  month: string;
  bytes: number;
  cumulativeBytes: number;
  fileCount: number;
}

export interface DiskCategoryBreakdown {
  category: DiskCategory;
  safety: ReclaimSafety;
  bytes: number;
  fileCount: number;
}

export interface DiskTopEntry {
  harness: HarnessId;
  category: DiskCategory;
  safety: ReclaimSafety;
  path: string;
  bytes: number;
  fileCount: number;
  mtimeMs: number;
  isDirectory: boolean;
}

export interface HarnessDiskSummary {
  harness: HarnessId;
  displayName: string;
  detected: boolean;
  totalBytes: number;
  reclaimableBytes: number;
  reviewableBytes: number;
  runtimeBytes: number;
  coreBytes: number;
  totalFiles: number;
  retention?: RetentionPolicy;
  expiringCount?: number;
  roots: Array<{ label: string; path: string; exists: boolean; bytes: number; fileCount: number }>;
  categories: DiskCategoryBreakdown[];
  ageBuckets: DiskAgeBuckets;
  monthlyGrowth: DiskMonthlyBucket[];
}

export interface ProjectStorageSummary {
  projectKey: string;
  projectName: string;
  projectPath?: string;
  sessionCount: number;
  totalBytes: number;
  harnesses: HarnessId[];
  lastUpdatedAt: number;
}

export interface DiskReport {
  generatedAt: number;
  durationMs: number;
  cached?: boolean;
  totalBytes: number;
  reclaimableBytes: number;
  reviewableBytes: number;
  runtimeBytes: number;
  coreBytes: number;
  totalFiles: number;
  ageBuckets: DiskAgeBuckets;
  monthlyGrowth: DiskMonthlyBucket[];
  harnesses: HarnessDiskSummary[];
  topDirectories: DiskTopEntry[];
  topFiles: DiskTopEntry[];
  largestSessions?: NormalizedSession[];
  projectStorage?: ProjectStorageSummary[];
  expiringSessionsCount?: number;
  warnings: AdapterWarning[];
}

export interface CleanupCandidate {
  id: string;
  harness: HarnessId;
  tier: 'reclaimable' | 'reviewable' | 'session';
  kind: 'directory' | 'file' | 'session';
  category: DiskCategory;
  safety: ReclaimSafety;
  titleEn: string;
  titleJa: string;
  impactEn: string;
  impactJa: string;
  paths: string[];
  bytes: number;
  fileCount: number;
  mtimeMs: number;
  oldestMtimeMs?: number;
  sessionId?: string;
  expiresAt?: number;
  canTrash: boolean;
  guidedCommand?: string;
  blockedReason?: string;
}

export interface CleanupPlanItem {
  candidateId: string;
  harness: HarnessId;
  tier: 'reclaimable' | 'reviewable' | 'session';
  kind: 'directory' | 'file' | 'session';
  titleEn: string;
  titleJa: string;
  paths: string[];
  bytes: number;
  fileCount: number;
  sessionId?: string;
  canTrash: boolean;
  guidedCommand?: string;
}

export interface CleanupBlockedItem {
  candidateId: string;
  path: string;
  reason: string;
}

export interface CleanupPlan {
  planId: string;
  createdAt: number;
  items: CleanupPlanItem[];
  blocked: CleanupBlockedItem[];
  totalBytes: number;
  totalFiles: number;
  exportableSessionIds: string[];
}

export interface CleanupExecuteResult {
  historyId: number;
  executedAt: number;
  moved: string[];
  failed: Array<{ path: string; error: string }>;
  skipped: CleanupBlockedItem[];
  exported: Array<{ sessionId: string; filePath: string; bytes: number }>;
  bytesFreed: number;
  exportDir?: string;
}

export interface CleanupHistoryEntry {
  id: number;
  executedAt: number;
  action: 'cleanup' | 'export';
  itemCount: number;
  bytesFreed: number;
  exportDir?: string;
  summary: Record<string, unknown>;
}

let csrfToken: string | undefined;

function readMetaCsrfToken(): string | undefined {
  if (typeof document === 'undefined') return undefined;
  const meta = document.querySelector('meta[name="harness-atlas-csrf"]');
  const value = meta?.getAttribute('content')?.trim();
  return value || undefined;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${text || res.statusText}`);
  }
  return (await res.json()) as T;
}

async function getCsrfToken(forceRefresh = false): Promise<string> {
  if (!forceRefresh) {
    if (csrfToken) return csrfToken;
    const meta = readMetaCsrfToken();
    if (meta) {
      csrfToken = meta;
      return meta;
    }
  }
  const status = await fetchJson<IndexStatus>('/api/status');
  if (!status.csrfToken) {
    throw new Error('Server did not provide a CSRF token');
  }
  csrfToken = status.csrfToken;
  return csrfToken;
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const send = async (token: string) =>
    fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Harness-Atlas-Token': token,
      },
      body: JSON.stringify(body),
    });

  let res = await send(await getCsrfToken());
  if (res.status === 403) {
    res = await send(await getCsrfToken(true));
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${text || res.statusText}`);
  }
  return (await res.json()) as T;
}

export const api = {
  getStatus: () => fetchJson<IndexStatus>('/api/status'),

  getProjects: (params: { sort?: string; q?: string } = {}) => {
    const sp = new URLSearchParams();
    if (params.sort) sp.set('sort', params.sort);
    if (params.q) sp.set('q', params.q);
    return fetchJson<{ total: number; projects: ProjectSummary[] }>(`/api/projects?${sp.toString()}`);
  },

  getProjectDetail: (key: string) =>
    fetchJson<ProjectDetail>(`/api/projects/detail?key=${encodeURIComponent(key)}`),

  getSessions: (params: {
    harness?: string;
    projectKey?: string;
    q?: string;
    expiring?: boolean;
    sort?: string;
    order?: string;
    limit?: number;
    offset?: number;
  } = {}) => {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === '' || v === false) continue;
      sp.set(k, v === true ? '1' : String(v));
    }
    return fetchJson<{ total: number; sessions: NormalizedSession[] }>(`/api/sessions?${sp.toString()}`);
  },

  getRetention: () => fetchJson<RetentionReport>('/api/retention'),

  getSessionDetail: (id: string) =>
    fetchJson<SessionDetail>(`/api/sessions/detail?id=${encodeURIComponent(id)}`),

  search: (params: {
    q: string;
    harness?: string;
    role?: string;
    projectKey?: string;
    limit?: number;
  }) => {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== '') sp.set(k, String(v));
    }
    return fetchJson<SearchResult>(`/api/search?${sp.toString()}`);
  },

  getDisk: (refresh = false) =>
    fetchJson<DiskReport>(`/api/disk${refresh ? '?refresh=1' : ''}`),

  reindex: (force = false) => postJson<{ status: IndexStatus }>('/api/reindex', { force }),

  getCleanupCandidates: () =>
    fetchJson<{
      candidates: CleanupCandidate[];
      history: CleanupHistoryEntry[];
      defaultExportDir: string;
      totalTrackedBytes?: number;
    }>('/api/cleanup/candidates'),

  planCleanup: (candidateIds: string[]) =>
    postJson<CleanupPlan>('/api/cleanup/plan', { candidateIds }),

  executeCleanup: (params: {
    candidateIds: string[];
    exportSessionsFirst?: boolean;
    exportDir?: string;
  }) => postJson<CleanupExecuteResult>('/api/cleanup/execute', params),

  getSessionExportUrl: (id: string) =>
    `/api/sessions/export?id=${encodeURIComponent(id)}&thinking=1&tools=1`,
};
