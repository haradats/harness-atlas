export type HarnessId =
  | 'claude'
  | 'codex'
  | 'antigravity'
  | 'gemini-cli'
  | 'cursor'
  | 'hermes';

export type SourceKind = 'local_harness' | 'browser_export' | 'external_link';

export type DiskCategory =
  | 'chats'
  | 'databases'
  | 'cache'
  | 'logs'
  | 'snapshots'
  | 'runtime'
  | 'other';

export type ReclaimSafety = 'reclaimable' | 'reviewable' | 'runtime' | 'core';

export type RetentionMode = 'auto_prune' | 'unlimited';

export interface RetentionPolicy {
  mode: RetentionMode;
  days?: number;
  maxCount?: number;
  source: 'settings' | 'default' | 'documented';
  verifiedAt: string; // e.g. '2026-12'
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
  timestamp?: number; // epoch ms
  tokens?: number;
}

export interface NormalizedSession {
  id: string; // `${harness}:${variant ? variant + ':' : ''}${nativeId}`
  harness: HarnessId;
  sourceKind: SourceKind;
  variant?: string; // e.g. 'desktop' | 'cli'
  nativeId: string;
  title: string;
  preview: string;
  projectKey?: string;
  projectPath?: string;
  projectName?: string;
  gitBranch?: string;
  model?: string;
  createdAt: number; // epoch ms
  updatedAt: number; // epoch ms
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
  expiresAt?: number; // epoch ms when auto-prune harness may delete this session
  metadata?: Record<string, unknown>;
}

export interface ParsedSessionBundle {
  session: NormalizedSession;
  messages: NormalizedMessage[];
}

export interface SourceDescriptor {
  sourceKey: string; // unique stable key per harness source
  harness: HarnessId;
  kind: 'file' | 'sqlite_db' | 'composite';
  path: string;
  mtimeMs: number;
  sizeBytes: number;
  variant?: string;
  extra?: Record<string, unknown>;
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
  notes?: string;
}

export interface DiskRule {
  rootPath: string;
  label: string;
  excludeNames?: string[];
  classify: (relativePath: string, isDirectory: boolean) => DiskCategory;
}

export interface HarnessDiskSpec {
  harness: HarnessId;
  displayName: string;
  rules: DiskRule[];
}

export interface DiskAgeBuckets {
  lt30d: number;
  d30to90: number;
  d90to180: number;
  gt180d: number;
}

export interface DiskMonthlyBucket {
  month: string; // YYYY-MM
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

export interface HarnessDiskRootSummary {
  label: string;
  path: string;
  exists: boolean;
  bytes: number;
  fileCount: number;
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
  roots: HarnessDiskRootSummary[];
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

export interface ProjectLink {
  id: number;
  projectKey: string;
  kind: string; // e.g. 'browser_chat' | 'repo' | 'note' | 'url'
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

export interface SearchHit {
  sessionId: string;
  harness: HarnessId;
  variant?: string;
  sessionTitle: string;
  projectKey?: string;
  projectName?: string;
  messageSeq: number; // -1 when matching session title/preview without message body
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

export interface SessionListOptions {
  harness?: HarnessId | HarnessId[];
  projectKey?: string;
  project?: string;
  q?: string;
  from?: number;
  to?: number;
  expiringOnly?: boolean;
  sort?: 'updated' | 'created' | 'size' | 'messages' | 'expires';
  order?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

export interface SessionDetail {
  session: NormalizedSession;
  messages: NormalizedMessage[];
  projectLinks: ProjectLink[];
}

export interface IndexRunResult {
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  sourcesScanned: number;
  sourcesIndexed: number;
  sourcesSkipped: number;
  sourcesRemoved: number;
  sessionsIndexed: number;
  messagesIndexed: number;
  warnings: AdapterWarning[];
}

export interface IndexStatus {
  cacheDbPath: string;
  isIndexing: boolean;
  allowCleanup?: boolean;
  lastIndexedAt?: number;
  totalSessions: number;
  totalMessages: number;
  totalProjects: number;
  totalStorageBytes: number;
  harnessCounts: Partial<Record<HarnessId, number>>;
  detectedHarnesses: HarnessDetection[];
  lastWarnings: AdapterWarning[];
  lastRun?: IndexRunResult;
}

export type CleanupCandidateKind = 'directory' | 'file' | 'session';
export type CleanupTier = 'reclaimable' | 'reviewable' | 'session';

export interface CleanupCandidate {
  id: string;
  harness: HarnessId;
  tier: CleanupTier;
  kind: CleanupCandidateKind;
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
  tier: CleanupTier;
  kind: CleanupCandidateKind;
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

export interface RetentionReport {
  verifiedAt: string;
  withinDays: number;
  totalExpiring: number;
  expiringCounts: Partial<Record<HarnessId, number>>;
  harnesses: Array<{
    harness: HarnessId;
    displayName: string;
    detected: boolean;
    expiringCount: number;
    retention: RetentionPolicy;
  }>;
}

export interface OverviewHarnessRow {
  harness: HarnessId;
  displayName: string;
  detected: boolean;
  totalBytes: number;
  chatsAndDbBytes: number;
  reclaimableBytes: number;
  reviewableBytes: number;
  runtimeBytes: number;
  sessionCount: number;
  expiringCount: number;
  retention: RetentionPolicy;
}

export interface AtlasOverview {
  generatedAt: number;
  cached: boolean;
  lastIndexedAt?: number;
  totalBytes: number;
  chatsAndDbBytes: number;
  reclaimableBytes: number;
  reviewableBytes: number;
  runtimeBytes: number;
  totalSessions: number;
  totalMessages: number;
  totalProjects: number;
  totalExpiring: number;
  harnesses: OverviewHarnessRow[];
}
