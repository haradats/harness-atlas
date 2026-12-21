import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { HarnessAdapter } from '../adapters/base.js';
import { statSafe } from '../adapters/base.js';
import { measureDirSafe, validateCleanupPath } from './cleanup-guard.js';
import { categorySafety } from './disk-scanner.js';
import { exportSessionToFile } from './exporter.js';
import type { AtlasIndexDb } from './index-db.js';
import { claudeConfigRoot, codexHomeRoot, type PathEnv } from './paths.js';
import type { TrashMover } from './trash.js';
import type {
  CleanupBlockedItem,
  CleanupCandidate,
  CleanupExecuteResult,
  CleanupPlan,
  CleanupPlanItem,
  DiskCategory,
  HarnessId,
} from './types.js';

interface CuratedTargetSpec {
  id: string;
  harness: HarnessId;
  tier: 'reclaimable' | 'reviewable';
  category: DiskCategory;
  titleEn: string;
  titleJa: string;
  impactEn: string;
  impactJa: string;
  paths: string[];
}

function collectExistingSize(paths: string[]): {
  existingPaths: string[];
  bytes: number;
  fileCount: number;
  mtimeMs: number;
  oldestMtimeMs: number;
} {
  const existingPaths: string[] = [];
  let bytes = 0;
  let fileCount = 0;
  let mtimeMs = 0;
  let oldestMtimeMs = Number.POSITIVE_INFINITY;
  const seen = new Set<string>();

  for (const p of paths) {
    const resolved = path.resolve(p);
    const key = resolved.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const st = statSafe(resolved);
    if (!st || st.isSymbolicLink()) continue;

    if (st.isDirectory()) {
      const info = measureDirSafe(resolved);
      if (info.bytes <= 0 && info.fileCount <= 0) continue;
      existingPaths.push(resolved);
      bytes += info.bytes;
      fileCount += info.fileCount;
      if (info.maxMtimeMs > mtimeMs) mtimeMs = info.maxMtimeMs;
      if (info.minMtimeMs > 0 && info.minMtimeMs < oldestMtimeMs) oldestMtimeMs = info.minMtimeMs;
    } else if (st.isFile() && st.size > 0) {
      existingPaths.push(resolved);
      bytes += st.size;
      fileCount += 1;
      if (st.mtimeMs > mtimeMs) mtimeMs = st.mtimeMs;
      if (st.mtimeMs > 0 && st.mtimeMs < oldestMtimeMs) oldestMtimeMs = st.mtimeMs;
    }
  }

  return {
    existingPaths,
    bytes,
    fileCount,
    mtimeMs,
    oldestMtimeMs: Number.isFinite(oldestMtimeMs) ? oldestMtimeMs : mtimeMs,
  };
}

function findBakDirs(rootDir: string, maxDepth = 4): string[] {
  if (!fs.existsSync(rootDir)) return [];
  const found: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name.toLowerCase().endsWith('.bak')) {
          found.push(full);
          // Do not recurse inside already matched .bak dir
        } else {
          walk(full, depth + 1);
        }
      }
    }
  };
  walk(rootDir, 0);
  return found;
}

function findGeminiTmpLogDirs(geminiTmp: string): string[] {
  if (!fs.existsSync(geminiTmp)) return [];
  const found: string[] = [];
  try {
    for (const e of fs.readdirSync(geminiTmp, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const logsDir = path.join(geminiTmp, e.name, 'logs');
      if (fs.existsSync(logsDir)) found.push(logsDir);
    }
  } catch {
    // ignore
  }
  return found;
}

function collectTopLevelLogs(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const found: string[] = [];
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isFile() && /\.log(\.\d+)?$/i.test(e.name)) {
        found.push(path.join(dir, e.name));
      }
    }
  } catch {
    // ignore
  }
  return found;
}

export function getDefaultExportDir(env: PathEnv): string {
  return path.join(path.dirname(env.cacheDbPath), 'exports');
}

export function discoverCleanupCandidates(
  adapters: HarnessAdapter[],
  db: AtlasIndexDb,
  env: PathEnv,
): CleanupCandidate[] {
  const home = env.homeDir;
  const claudeRoot = claudeConfigRoot(env);
  const codexRoot = codexHomeRoot(env);
  const agyDesktop = path.join(home, '.gemini', 'antigravity');
  const agyCli = path.join(home, '.gemini', 'antigravity-cli');
  const geminiRoot = path.join(home, '.gemini');
  const cursorUser = path.join(env.appDataDir, 'Cursor', 'User');
  const hermesLocal = path.join(env.localAppDataDir, 'hermes');

  const specs: CuratedTargetSpec[] = [
    // Claude Code
    {
      id: 'dir:claude:caches',
      harness: 'claude',
      tier: 'reclaimable',
      category: 'cache',
      titleEn: 'Claude Code caches & downloads',
      titleJa: 'Claude Code キャッシュ・一時ファイル',
      impactEn: 'Safe to remove. Rebuilt automatically when needed; chat history is unaffected.',
      impactJa: '削除しても安全です。必要時に自動再生成され、会話履歴には影響しません。',
      paths: [
        path.join(claudeRoot, 'cache'),
        path.join(claudeRoot, 'image-cache'),
        path.join(claudeRoot, 'paste-cache'),
        path.join(claudeRoot, 'downloads'),
      ],
    },
    {
      id: 'dir:claude:logs',
      harness: 'claude',
      tier: 'reclaimable',
      category: 'logs',
      titleEn: 'Claude Code debug logs & telemetry',
      titleJa: 'Claude Code デバッグログ・テレメトリ',
      impactEn: 'Safe diagnostic logs. Chat history is unaffected.',
      impactJa: '診断用ログのため削除しても会話履歴には影響しません。',
      paths: [
        path.join(claudeRoot, 'debug'),
        path.join(claudeRoot, 'telemetry'),
        path.join(claudeRoot, 'daemon.log'),
      ],
    },
    {
      id: 'dir:claude:snapshots',
      harness: 'claude',
      tier: 'reviewable',
      category: 'snapshots',
      titleEn: 'Claude Code file-history & shell snapshots',
      titleJa: 'Claude Code file-history / shell-snapshots / backups',
      impactEn: 'Used for session checkpoint rollback/undo. Review before moving to Recycle Bin.',
      impactJa: '過去セッションの巻き戻し（undo）用データです。不要なもののみ整理推奨。',
      paths: [
        path.join(claudeRoot, 'file-history'),
        path.join(claudeRoot, 'shell-snapshots'),
        path.join(claudeRoot, 'backups'),
      ],
    },

    // Codex CLI
    {
      id: 'dir:codex:caches',
      harness: 'codex',
      tier: 'reclaimable',
      category: 'cache',
      titleEn: 'Codex CLI caches & temp files',
      titleJa: 'Codex CLI キャッシュ・一時領域',
      impactEn: 'Safe to remove. Does not affect threads or state_*.sqlite.',
      impactJa: '削除しても安全です。threads や state_*.sqlite には影響しません。',
      paths: [
        path.join(codexRoot, 'cache'),
        path.join(codexRoot, 'tmp'),
        path.join(codexRoot, '.tmp'),
        path.join(codexRoot, '.sandbox'),
      ],
    },
    {
      id: 'dir:codex:logs',
      harness: 'codex',
      tier: 'reclaimable',
      category: 'logs',
      titleEn: 'Codex CLI logs',
      titleJa: 'Codex CLI ログ',
      impactEn: 'Diagnostic logs only. Safe to move to Recycle Bin.',
      impactJa: '診断ログのみのため、ごみ箱へ移動しても安全です。',
      paths: [path.join(codexRoot, 'log')],
    },

    // Antigravity
    {
      id: 'dir:antigravity:logs-cache',
      harness: 'antigravity',
      tier: 'reclaimable',
      category: 'logs',
      titleEn: 'Antigravity (Desktop & CLI) logs, crashes & cache',
      titleJa: 'Antigravity (Desktop/CLI) ログ・クラッシュ・キャッシュ',
      impactEn: 'Safe diagnostic & cache files. Conversations and transcripts are preserved.',
      impactJa: 'ログとキャッシュのみ。会話履歴やトランスクリプトは保持されます。',
      paths: [
        path.join(agyDesktop, 'cache'),
        path.join(agyDesktop, 'log'),
        path.join(agyDesktop, 'crashes'),
        path.join(agyDesktop, 'cli.log'),
        path.join(agyCli, 'cache'),
        path.join(agyCli, 'log'),
        path.join(agyCli, 'crashes'),
        path.join(agyCli, 'cli.log'),
      ],
    },
    {
      id: 'dir:antigravity:media',
      harness: 'antigravity',
      tier: 'reviewable',
      category: 'cache',
      titleEn: 'Antigravity media cache (media_cas)',
      titleJa: 'Antigravity メディアキャッシュ (media_cas)',
      impactEn: 'Cached images/attachments. Removing may prevent older chat images from rendering.',
      impactJa: '過去チャットの画像・添付キャッシュです。削除すると旧画像が表示できなくなる可能性があります。',
      paths: [path.join(agyDesktop, 'media_cas'), path.join(agyCli, 'media_cas')],
    },

    // Gemini CLI
    {
      id: 'dir:gemini-cli:logs',
      harness: 'gemini-cli',
      tier: 'reclaimable',
      category: 'logs',
      titleEn: 'Gemini CLI logs',
      titleJa: 'Gemini CLI ログ',
      impactEn: 'Safe diagnostic logs. Chat sessions under tmp/*/chats are preserved.',
      impactJa: 'ログのみ。tmp/*/chats 配下の会話履歴は保持されます。',
      paths: [path.join(geminiRoot, 'logs'), ...findGeminiTmpLogDirs(path.join(geminiRoot, 'tmp'))],
    },

    // Cursor
    {
      id: 'dir:cursor:history',
      harness: 'cursor',
      tier: 'reviewable',
      category: 'snapshots',
      titleEn: 'Cursor Local History snapshots',
      titleJa: 'Cursor ローカル History スナップショット',
      impactEn: 'Editor file-edit timeline backups. Review before removing; chat DB is untouched.',
      impactJa: 'エディタのローカル編集履歴バックアップです。チャット DB には影響しません。',
      paths: [path.join(cursorUser, 'History')],
    },

    // Hermes
    {
      id: 'dir:hermes:caches',
      harness: 'hermes',
      tier: 'reclaimable',
      category: 'cache',
      titleEn: 'Hermes caches (audio, image, bootstrap, pastes)',
      titleJa: 'Hermes 各種キャッシュ（audio / image / bootstrap / pastes）',
      impactEn: 'Reclaimable caches. Conversation history in state.db is unaffected.',
      impactJa: '削減可能なキャッシュ群です。state.db の会話履歴には影響しません。',
      paths: [
        path.join(hermesLocal, 'cache'),
        path.join(hermesLocal, 'audio_cache'),
        path.join(hermesLocal, 'image_cache'),
        path.join(hermesLocal, 'images'),
        path.join(hermesLocal, 'bootstrap-cache'),
        path.join(hermesLocal, 'pastes'),
      ],
    },
    {
      id: 'dir:hermes:logs',
      harness: 'hermes',
      tier: 'reclaimable',
      category: 'logs',
      titleEn: 'Hermes logs',
      titleJa: 'Hermes ログ',
      impactEn: 'Diagnostic logs only. Safe to move to Recycle Bin.',
      impactJa: '診断ログのみのため、ごみ箱へ移動しても安全です。',
      paths: [path.join(hermesLocal, 'logs'), ...collectTopLevelLogs(hermesLocal)],
    },
    {
      id: 'dir:hermes:backups',
      harness: 'hermes',
      tier: 'reviewable',
      category: 'snapshots',
      titleEn: 'Hermes backups & .bak build directories',
      titleJa: 'Hermes バックアップ・旧 .bak ビルド',
      impactEn: 'Old backups and leftover *.bak build folders (e.g. win-unpacked.bak). Review before removing.',
      impactJa: 'バックアップおよび旧 *.bak ビルドフォルダ（例: win-unpacked.bak）です。確認後に整理推奨。',
      paths: [
        path.join(hermesLocal, 'backups'),
        path.join(hermesLocal, '.curator_backups'),
        ...findBakDirs(hermesLocal, 4),
      ],
    },
  ];

  const candidates: CleanupCandidate[] = [];

  for (const spec of specs) {
    const info = collectExistingSize(spec.paths);
    if (info.existingPaths.length === 0 || info.bytes <= 0) continue;
    candidates.push({
      id: spec.id,
      harness: spec.harness,
      tier: spec.tier,
      kind: 'directory',
      category: spec.category,
      safety: categorySafety(spec.category),
      titleEn: spec.titleEn,
      titleJa: spec.titleJa,
      impactEn: spec.impactEn,
      impactJa: spec.impactJa,
      paths: info.existingPaths,
      bytes: info.bytes,
      fileCount: info.fileCount,
      mtimeMs: info.mtimeMs,
      oldestMtimeMs: info.oldestMtimeMs,
      canTrash: true,
    });
  }

  // Session candidates: union of expiring soon, oldest/stale (>90d), and largest 30 (up to 200+)
  const sessionMap = new Map<string, ReturnType<AtlasIndexDb['listSessions']>['sessions'][number]>();
  for (const s of db.listSessions({ expiringOnly: true, limit: 150 }).sessions) sessionMap.set(s.id, s);
  for (const s of db.listSessions({ to: Date.now() - 90 * 86_400_000, sort: 'size', limit: 100 }).sessions) {
    sessionMap.set(s.id, s);
  }
  for (const s of db.listSessions({ sort: 'updated', order: 'asc', limit: 100 }).sessions) {
    sessionMap.set(s.id, s);
  }
  for (const s of db.listSessions({ sort: 'size', limit: 40 }).sessions) sessionMap.set(s.id, s);

  for (const s of sessionMap.values()) {
    let canTrash = false;
    let paths: string[] = [];
    let guidedCommand: string | undefined;
    let blockedReason: string | undefined;

    if (s.harness === 'codex') {
      guidedCommand = s.resumeCommand ? `codex delete ${s.nativeId}` : `codex delete ${s.nativeId}`;
      blockedReason = 'Use "codex delete <id>" to keep state_*.sqlite consistent.';
    } else if (s.harness === 'claude' || s.harness === 'gemini-cli') {
      const check = validateCleanupPath(s.sourcePath, adapters, env);
      if (check.ok) {
        canTrash = true;
        paths = [check.resolvedPath];
      } else {
        blockedReason = check.reason;
      }
    } else if (s.harness === 'cursor' && s.variant === 'agent-transcript') {
      const check = validateCleanupPath(s.sourcePath, adapters, env);
      if (check.ok) {
        canTrash = true;
        paths = [check.resolvedPath];
      } else {
        blockedReason = check.reason;
      }
    } else if (s.harness === 'antigravity') {
      // Only trash the conversation's brain/<id> folder if it exists — leave SQLite summaries untouched
      const rootDir = path.join(home, '.gemini', s.variant === 'cli' ? 'antigravity-cli' : 'antigravity');
      const brainDir = path.join(rootDir, 'brain', s.nativeId);
      const check = validateCleanupPath(brainDir, adapters, env);
      if (check.ok && check.bytes > 0) {
        canTrash = true;
        paths = [check.resolvedPath];
      } else {
        blockedReason = 'Metadata stored in shared SQLite DB; export to Markdown supported.';
      }
    } else {
      blockedReason = 'Stored inside shared SQLite database; export to Markdown supported.';
    }

    candidates.push({
      id: `session:${s.id}`,
      harness: s.harness,
      tier: 'session',
      kind: 'session',
      category: 'chats',
      safety: 'core',
      titleEn: s.title,
      titleJa: s.title,
      impactEn: canTrash
        ? 'Moves session file/brain folder to Recycle Bin. Recommend exporting Markdown first.'
        : blockedReason ?? 'Export to Markdown supported.',
      impactJa: canTrash
        ? 'セッションファイル／brainフォルダをごみ箱へ移動します。削除前の Markdown 退避を推奨。'
        : blockedReason ?? 'Markdown エクスポートのみ対応。',
      paths,
      bytes: s.storageBytes,
      fileCount: paths.length,
      mtimeMs: s.updatedAt,
      oldestMtimeMs: s.createdAt,
      sessionId: s.id,
      expiresAt: s.expiresAt,
      canTrash,
      guidedCommand,
      blockedReason,
    });
  }

  candidates.sort((a, b) => {
    const tierOrder = { reclaimable: 0, reviewable: 1, session: 2 };
    if (tierOrder[a.tier] !== tierOrder[b.tier]) return tierOrder[a.tier] - tierOrder[b.tier];
    return b.bytes - a.bytes;
  });

  return candidates;
}

export function buildCleanupPlan(
  candidateIds: string[],
  allCandidates: CleanupCandidate[],
  adapters: HarnessAdapter[],
  env: PathEnv,
): CleanupPlan {
  const byId = new Map(allCandidates.map((c) => [c.id, c]));
  const items: CleanupPlanItem[] = [];
  const blocked: CleanupBlockedItem[] = [];
  const exportableSessionIds: string[] = [];
  let totalBytes = 0;
  let totalFiles = 0;

  for (const id of new Set(candidateIds)) {
    const cand = byId.get(id);
    if (!cand) {
      blocked.push({ candidateId: id, path: id, reason: 'Candidate no longer exists' });
      continue;
    }

    if (cand.sessionId) exportableSessionIds.push(cand.sessionId);

    if (!cand.canTrash || cand.paths.length === 0) {
      blocked.push({
        candidateId: cand.id,
        path: cand.titleEn,
        reason: cand.blockedReason ?? 'Cannot move to Recycle Bin directly',
      });
      continue;
    }

    const validPaths: string[] = [];
    let itemBytes = 0;
    let itemFiles = 0;
    for (const p of cand.paths) {
      const check = validateCleanupPath(p, adapters, env);
      if (check.ok) {
        validPaths.push(check.resolvedPath);
        itemBytes += check.bytes;
        itemFiles += check.fileCount;
      } else {
        blocked.push({ candidateId: cand.id, path: p, reason: check.reason });
      }
    }

    if (validPaths.length > 0) {
      items.push({
        candidateId: cand.id,
        harness: cand.harness,
        tier: cand.tier,
        kind: cand.kind,
        titleEn: cand.titleEn,
        titleJa: cand.titleJa,
        paths: validPaths,
        bytes: itemBytes,
        fileCount: itemFiles,
        sessionId: cand.sessionId,
        canTrash: true,
        guidedCommand: cand.guidedCommand,
      });
      totalBytes += itemBytes;
      totalFiles += itemFiles;
    }
  }

  return {
    planId: crypto.randomUUID(),
    createdAt: Date.now(),
    items,
    blocked,
    totalBytes,
    totalFiles,
    exportableSessionIds: [...new Set(exportableSessionIds)],
  };
}

export async function executeCleanupPlan(
  plan: CleanupPlan,
  opts: {
    db: AtlasIndexDb;
    adapters: HarnessAdapter[];
    env: PathEnv;
    trashMover: TrashMover;
    exportSessionsFirst?: boolean;
    exportDir?: string;
  },
): Promise<CleanupExecuteResult> {
  const executedAt = Date.now();
  const exportDir = opts.exportDir ?? getDefaultExportDir(opts.env);
  const exported: Array<{ sessionId: string; filePath: string; bytes: number }> = [];
  const skipped: CleanupBlockedItem[] = [...plan.blocked];
  const failedExportSessions = new Set<string>();

  // Step 1: Export sessions to Markdown BEFORE moving anything to Trash
  if (opts.exportSessionsFirst && plan.exportableSessionIds.length > 0) {
    for (const sid of plan.exportableSessionIds) {
      const detail = opts.db.getSessionDetail(sid);
      if (!detail) continue;
      try {
        const res = exportSessionToFile(detail, exportDir, {
          includeThinking: true,
          includeTools: true,
        });
        exported.push({ sessionId: sid, filePath: res.filePath, bytes: res.bytes });
      } catch (err) {
        failedExportSessions.add(sid);
        skipped.push({
          candidateId: `session:${sid}`,
          path: sid,
          reason: `Markdown export failed, aborted trash move: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  // Step 2: Re-validate every path immediately before moving (defense in depth)
  const pathsToMove: string[] = [];
  const sizeByPath = new Map<string, number>();
  const isDirByPath = new Map<string, boolean>();

  for (const item of plan.items) {
    if (item.sessionId && failedExportSessions.has(item.sessionId)) continue;
    for (const p of item.paths) {
      const check = validateCleanupPath(p, opts.adapters, opts.env);
      if (!check.ok) {
        skipped.push({ candidateId: item.candidateId, path: p, reason: check.reason });
        continue;
      }
      pathsToMove.push(check.resolvedPath);
      sizeByPath.set(check.resolvedPath, check.bytes);
      isDirByPath.set(check.resolvedPath, check.isDirectory);
    }
  }

  // Step 3: Move validated targets to Recycle Bin / Trash
  const trashRes = await opts.trashMover.moveToTrash(pathsToMove);
  const movedSet = new Set(trashRes.moved);
  let bytesFreed = 0;
  for (const p of pathsToMove) {
    const initial = sizeByPath.get(p) ?? 0;
    if (movedSet.has(p)) {
      bytesFreed += initial;
    } else if (isDirByPath.get(p) && fs.existsSync(p)) {
      // Partial directory cleanup fallback: measure reclaimed delta accurately
      const remaining = measureDirSafe(p).bytes;
      if (remaining < initial) {
        bytesFreed += initial - remaining;
      }
    }
  }

  const historyId = opts.db.recordCleanupHistory({
    executedAt,
    action: 'cleanup',
    itemCount: trashRes.moved.length,
    bytesFreed,
    exportDir: exported.length > 0 ? exportDir : undefined,
    summary: {
      moved: trashRes.moved,
      failed: trashRes.failed,
      skippedCount: skipped.length,
      exportedCount: exported.length,
    },
  });

  return {
    historyId,
    executedAt,
    moved: trashRes.moved,
    failed: trashRes.failed,
    skipped,
    exported,
    bytesFreed,
    exportDir: exported.length > 0 ? exportDir : undefined,
  };
}
