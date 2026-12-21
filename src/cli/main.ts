import { createInterface } from 'node:readline/promises';
import { Command } from 'commander';
import pc from 'picocolors';
import { createAtlasService, type AtlasService } from '../core/service.js';
import type { AtlasOverview, HarnessId } from '../core/types.js';
import { startServer } from '../server/index.js';
import { formatBytes, formatRelativeTime, formatSnippetCli, truncate } from './format.js';

const program = new Command();

program
  .name('harness-atlas')
  .description(
    'Browse, cross-search, project-link, audit disk usage, and safely clean up AI coding harness histories.',
  )
  .version('0.1.0')
  .option('--db <path>', 'Override cache SQLite DB path');

function openService(cmd: Command): AtlasService {
  const dbPath = cmd.optsWithGlobals<{ db?: string }>().db;
  return createAtlasService({ env: dbPath ? { cacheDbPath: dbPath } : undefined });
}

function getDbPath(cmd: Command): string | undefined {
  return cmd.optsWithGlobals<{ db?: string }>().db;
}

function printOverview(ov: AtlasOverview): void {
  const sourceTag = ov.cached
    ? pc.dim(`cached ${formatRelativeTime(ov.generatedAt)}`)
    : pc.green('live scan');
  console.log(`${pc.bold('harness-atlas')} — AI Storage & Session Overview (${sourceTag})`);
  console.log(
    `Total: ${pc.bold(formatBytes(ov.totalBytes))} | Chats/DB: ${formatBytes(ov.chatsAndDbBytes)} | Reclaimable: ${pc.yellow(formatBytes(ov.reclaimableBytes))} | Reviewable: ${pc.cyan(formatBytes(ov.reviewableBytes))} | Runtime: ${pc.magenta(formatBytes(ov.runtimeBytes))}`,
  );
  console.log(
    `Sessions: ${ov.totalSessions} across ${ov.totalProjects} projects | Expiring (<=7d): ${ov.totalExpiring > 0 ? pc.red(String(ov.totalExpiring)) : '0'}`,
  );
  console.log('');

  const header = [
    'Harness'.padEnd(18),
    'Total'.padStart(9),
    'Chats/DB'.padStart(9),
    'Reclaim'.padStart(9),
    'Review'.padStart(9),
    'Sessions'.padStart(9),
    '  Retention',
  ].join(' ');
  console.log(pc.bold(header));
  console.log(pc.dim('─'.repeat(header.length + 14)));

  for (const h of ov.harnesses) {
    const retStr =
      h.retention.mode === 'auto_prune'
        ? pc.yellow(`auto-prune ${h.retention.days}d${h.expiringCount > 0 ? ` (${h.expiringCount} exp)` : ''}`)
        : pc.dim('unlimited');
    const reclaimStr = h.reclaimableBytes > 0 ? pc.yellow(formatBytes(h.reclaimableBytes).padStart(9)) : pc.dim(formatBytes(0).padStart(9));
    const reviewStr = h.reviewableBytes > 0 ? pc.cyan(formatBytes(h.reviewableBytes).padStart(9)) : pc.dim(formatBytes(0).padStart(9));

    console.log(
      [
        h.displayName.padEnd(18),
        formatBytes(h.totalBytes).padStart(9),
        formatBytes(h.chatsAndDbBytes).padStart(9),
        reclaimStr,
        reviewStr,
        String(h.sessionCount).padStart(9),
        `  ${retStr}`,
      ].join(' '),
    );
  }
}

async function promptOpenBrowser(): Promise<'readonly' | 'cleanup' | 'cancel'> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return 'cancel';
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const ans = (
      await rl.question(
        '\nOpen Web UI in browser? [r] Read-Only / [c] Enable Recycle Bin cleanup / [N] Cancel: ',
      )
    )
      .trim()
      .toLowerCase();
    if (ans === 'c' || ans === 'clean' || ans === 'cleanup') return 'cleanup';
    if (ans === 'r' || ans === 'ro' || ans === 'read' || ans === 'readonly' || ans === 'y' || ans === 'yes') {
      return 'readonly';
    }
    return 'cancel';
  } catch {
    return 'cancel';
  } finally {
    rl.close();
  }
}

// Default command: show per-harness overview & optionally launch Web UI
program
  .command('overview', { isDefault: true })
  .description('Show per-harness storage/reclaimable summary and optionally open Web UI')
  .option('--refresh', 'Force re-index and fresh disk scan')
  .option('--no-prompt', 'Skip interactive browser launch prompt')
  .option('-p, --port <number>', 'Web UI port if launched', '4321')
  .option('--host <host>', 'Web UI bind host if launched', '127.0.0.1')
  .option('--allow-non-loopback', 'Allow binding the Web UI to a non-loopback address')
  .option('--json', 'Output JSON (implies --no-prompt)')
  .action(async (opts, cmd) => {
    const dbPath = getDbPath(cmd);
    const service = openService(cmd);
    let launched = false;
    try {
      const ov = await service.getOverview({ refresh: Boolean(opts.refresh) });
      if (opts.json) {
        console.log(JSON.stringify(ov, null, 2));
        return;
      }
      printOverview(ov);

      const shouldPrompt = opts.prompt !== false && process.stdin.isTTY && process.stdout.isTTY;
      if (shouldPrompt) {
        const choice = await promptOpenBrowser();
        if (choice !== 'cancel') {
          launched = true;
          service.close();
          try {
            await startServer({
              port: Number(opts.port),
              host: String(opts.host),
              open: true,
              noIndex: true,
              allowCleanup: choice === 'cleanup',
              allowNonLoopback: Boolean(opts.allowNonLoopback),
              dbPath,
            });
          } catch (err) {
            console.error(err instanceof Error ? err.message : String(err));
            process.exitCode = 1;
          }
        }
      } else {
        console.log(pc.dim('\nTip: run `hatlas serve --open` (Read-Only) or `hatlas serve --open --allow-cleanup`.'));
      }
    } finally {
      if (!launched) service.close();
    }
  });

program
  .command('serve')
  .description('Start local Web UI server (Read-Only by default, loopback only)')
  .option('-p, --port <number>', 'Port to listen on', '4321')
  .option('--host <host>', 'Bind host (loopback only unless --allow-non-loopback)', '127.0.0.1')
  .option('--allow-non-loopback', 'Allow binding to a non-loopback address (exposes histories on the network)')
  .option('--open', 'Open browser automatically')
  .option('--allow-cleanup', 'Enable moving selected items to the OS Recycle Bin from the Web UI')
  .option('--no-index', 'Skip background indexing on startup')
  .action(async (opts, cmd) => {
    try {
      await startServer({
        port: Number(opts.port),
        host: String(opts.host),
        open: Boolean(opts.open),
        noIndex: opts.index === false,
        allowCleanup: Boolean(opts.allowCleanup),
        allowNonLoopback: Boolean(opts.allowNonLoopback),
        dbPath: getDbPath(cmd),
      });
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
  });

program
  .command('status')
  .description('Show detected harnesses and index status')
  .option('--json', 'Output JSON')
  .action((opts, cmd) => {
    const service = openService(cmd);
    try {
      const status = service.getStatus();
      if (opts.json) {
        console.log(JSON.stringify(status, null, 2));
        return;
      }
      console.log(pc.bold('harness-atlas status') + pc.dim(' (Safe / Read-Only Index)'));
      console.log(`Cache DB : ${status.cacheDbPath}`);
      console.log(`Indexed  : ${status.lastIndexedAt ? formatRelativeTime(status.lastIndexedAt) : 'never'}`);
      console.log(
        `Totals   : ${status.totalSessions} sessions | ${status.totalMessages} messages | ${status.totalProjects} projects | ${formatBytes(status.totalStorageBytes)}`,
      );
      console.log('\nDetected harnesses:');
      for (const h of status.detectedHarnesses) {
        const count = status.harnessCounts[h.id] ?? 0;
        const badge = h.detected ? pc.green('FOUND') : pc.dim('MISS ');
        const retTag = h.retention
          ? h.retention.mode === 'auto_prune'
            ? pc.yellow(` [auto-prune ${h.retention.days}d]`)
            : pc.dim(' [unlimited local]')
          : '';
        console.log(`  [${badge}] ${h.displayName.padEnd(20)} (${h.id}) sessions=${count}${retTag}`);
        for (const r of h.roots) console.log(pc.dim(`          ${r}`));
      }
    } finally {
      service.close();
    }
  });

program
  .command('index')
  .description('Scan and incrementally index all detected harnesses')
  .option('--force', 'Force full re-index ignoring mtime/size cache')
  .option('--json', 'Output JSON')
  .action(async (opts, cmd) => {
    const service = openService(cmd);
    try {
      const { run } = await service.reindex({ force: Boolean(opts.force) });
      if (opts.json) {
        console.log(JSON.stringify(run, null, 2));
        return;
      }
      console.log(
        pc.green('Index complete') +
          ` in ${run.durationMs}ms (scanned=${run.sourcesScanned}, indexed=${run.sourcesIndexed}, skipped=${run.sourcesSkipped}, removed=${run.sourcesRemoved})`,
      );
      console.log(`Sessions indexed: ${run.sessionsIndexed} | Messages indexed: ${run.messagesIndexed}`);
      if (run.warnings.length > 0) {
        console.log(pc.yellow(`Warnings: ${run.warnings.length}`));
        for (const w of run.warnings.slice(0, 10)) {
          console.log(pc.dim(`  [${w.harness}] ${w.code ?? 'WARN'}: ${w.message}${w.path ? ` (${w.path})` : ''}`));
        }
      }
    } finally {
      service.close();
    }
  });

program
  .command('projects')
  .description('List canonical projects aggregating sessions across harnesses')
  .option('--sort <field>', 'updated | size | sessions | name', 'updated')
  .option('-q, --query <text>', 'Filter by name or path')
  .option('--json', 'Output JSON')
  .action((opts, cmd) => {
    const service = openService(cmd);
    try {
      const projects = service.listProjects({ sort: opts.sort, q: opts.query });
      if (opts.json) {
        console.log(JSON.stringify(projects, null, 2));
        return;
      }
      if (projects.length === 0) {
        console.log('No projects indexed yet. Run: harness-atlas index');
        return;
      }
      for (const p of projects) {
        const hs = p.harnesses.join(', ');
        console.log(
          `${pc.bold(p.name.padEnd(28))} ${String(p.sessionCount).padStart(4)} sess  ${formatBytes(p.totalStorageBytes).padStart(9)}  ${formatRelativeTime(p.latestAt).padStart(10)}  [${pc.cyan(hs)}]`,
        );
        if (p.primaryPath) console.log(pc.dim(`  ${p.primaryPath}`));
      }
    } finally {
      service.close();
    }
  });

program
  .command('list')
  .description('List indexed chat sessions')
  .option('--harness <id>', 'Filter by harness id')
  .option('--project <text>', 'Filter by project name/path')
  .option('--expiring', 'Show only sessions expiring within 7 days / overdue')
  .option('--sort <field>', 'updated | created | size | messages | expires', 'updated')
  .option('-l, --limit <n>', 'Max rows', '30')
  .option('--json', 'Output JSON')
  .action((opts, cmd) => {
    const service = openService(cmd);
    try {
      const res = service.listSessions({
        harness: opts.harness as HarnessId | undefined,
        project: opts.project,
        expiringOnly: Boolean(opts.expiring),
        sort: opts.sort,
        limit: Number(opts.limit),
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      console.log(pc.dim(`Showing ${res.sessions.length} of ${res.total} sessions:`));
      for (const s of res.sessions) {
        const tag = `[${s.harness}${s.variant ? ':' + s.variant : ''}]`.padEnd(18);
        const size = formatBytes(s.storageBytes).padStart(9);
        const when = formatRelativeTime(s.updatedAt).padStart(10);
        const proj = s.projectName ? pc.cyan(` (${s.projectName})`) : '';
        console.log(`${pc.green(tag)} ${size} ${when}  ${truncate(s.title, 60)}${proj}`);
        console.log(pc.dim(`  id: ${s.id}`));
      }
    } finally {
      service.close();
    }
  });

program
  .command('search <query>')
  .description('Full-text cross-harness search (Japanese/CJK & English)')
  .option('--harness <id>', 'Filter by harness id')
  .option('--role <role>', 'Filter by role: user | assistant | tool | system')
  .option('--project-key <key>', 'Filter by canonical projectKey')
  .option('-l, --limit <n>', 'Max hits', '20')
  .option('--compact', 'Compact output for agent / script consumption')
  .option('--json', 'Output JSON')
  .action((query: string, opts, cmd) => {
    const service = openService(cmd);
    try {
      const res = service.search({
        query,
        harness: opts.harness as HarnessId | undefined,
        role: opts.role,
        projectKey: opts.projectKey,
        limit: Number(opts.limit),
      });
      if (opts.json) {
        if (opts.compact) {
          console.log(
            JSON.stringify({
              q: res.query,
              mode: res.mode,
              total: res.total,
              hits: res.hits.map((h) => ({
                id: h.sessionId,
                h: h.harness,
                seq: h.messageSeq,
                r: h.role,
                p: h.projectName,
                t: h.sessionTitle,
                s: h.snippet.replace(/\[\[\/?MATCH\]\]/g, ''),
              })),
            }),
          );
        } else {
          console.log(JSON.stringify(res, null, 2));
        }
        return;
      }
      console.log(pc.dim(`Query "${res.query}" (${res.mode}) — ${res.total} hit(s)`));
      for (const h of res.hits) {
        console.log(
          `\n${pc.green(`[${h.harness}]`)} ${pc.bold(truncate(h.sessionTitle, 70))}${h.projectName ? pc.cyan(` (${h.projectName})`) : ''}`,
        );
        console.log(pc.dim(`  id: ${h.sessionId}  seq: ${h.messageSeq}  role: ${h.role}`));
        console.log(`  ${formatSnippetCli(h.snippet)}`);
      }
    } finally {
      service.close();
    }
  });

program
  .command('show <sessionId>')
  .description('Display a conversation transcript')
  .option('--thinking', 'Include thinking / reasoning blocks')
  .option('--tools', 'Include tool calls and outputs')
  .option('--compact', 'Compact output for agent / script consumption')
  .option('--json', 'Output JSON')
  .action((sessionId: string, opts, cmd) => {
    const service = openService(cmd);
    try {
      const detail = service.getSessionDetail(sessionId, {
        includeTools: Boolean(opts.tools),
      });
      if (!detail) {
        console.error(`Session not found: ${sessionId}`);
        process.exitCode = 1;
        return;
      }
      if (opts.json) {
        if (opts.compact) {
          console.log(
            JSON.stringify({
              id: detail.session.id,
              harness: detail.session.harness,
              title: detail.session.title,
              project: detail.session.projectPath ?? detail.session.projectName,
              messages: detail.messages.map((m) => ({
                seq: m.seq,
                role: m.role,
                content: m.content.slice(0, 1200),
              })),
            }),
          );
        } else {
          console.log(JSON.stringify(detail, null, 2));
        }
        return;
      }

      const s = detail.session;
      console.log(pc.bold(s.title));
      console.log(
        pc.dim(
          `${s.harness}${s.variant ? ':' + s.variant : ''} | ${s.projectPath ?? '-'} | ${formatBytes(s.storageBytes)} | ${s.messageCount} msgs`,
        ),
      );
      if (s.resumeCommand) console.log(pc.dim(`Resume: ${s.resumeCommand}`));
      console.log(pc.dim(`Source: ${s.sourcePath}`));
      console.log('');

      for (const m of detail.messages) {
        const roleLabel =
          m.role === 'user'
            ? pc.cyan('USER')
            : m.role === 'assistant'
              ? pc.green('ASSISTANT')
              : pc.yellow(m.role.toUpperCase());
        console.log(`${pc.dim(`#${m.seq}`)} ${roleLabel}`);
        if (opts.thinking && m.thinking) {
          console.log(pc.dim(`[thinking] ${truncate(m.thinking, 400)}`));
        }
        if (m.content) console.log(m.content);
        if (opts.tools && m.toolCalls) {
          for (const tc of m.toolCalls) {
            console.log(pc.magenta(`  [tool:${tc.name}] ${truncate(tc.input ?? '', 120)}`));
            if (tc.output) console.log(pc.dim(`    -> ${truncate(tc.output, 200)}`));
          }
        }
        console.log('');
      }
    } finally {
      service.close();
    }
  });

program
  .command('retention')
  .description('Show live retention & auto-prune policies across all harnesses')
  .option('--json', 'Output JSON')
  .action((opts, cmd) => {
    const service = openService(cmd);
    try {
      const report = service.getRetentionReport(7);
      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }

      console.log(
        pc.bold('Retention & Lifecycle Policies') +
          pc.dim(` (verified ${report.verifiedAt}; rules may evolve across versions)`),
      );
      console.log(
        `Expiring within ${report.withinDays}d / overdue: ${report.totalExpiring > 0 ? pc.yellow(String(report.totalExpiring)) : '0'} session(s)\n`,
      );
      for (const h of report.harnesses) {
        const r = h.retention;
        const badge =
          r.mode === 'auto_prune'
            ? pc.yellow(`AUTO-PRUNE ${r.days}d${r.maxCount ? ` / max ${r.maxCount}` : ''}`)
            : pc.dim('UNLIMITED LOCAL');
        const exp = h.expiringCount > 0 ? pc.red(` [${h.expiringCount} expiring]`) : '';
        console.log(`${pc.bold(h.displayName.padEnd(20))} ${badge} ${pc.dim(`(${r.source})`)}${exp}`);
        console.log(`  ${r.summaryEn}`);
        if (r.prunedItemsEn) console.log(pc.dim(`  Pruned: ${r.prunedItemsEn}`));
        if (r.keptItemsEn) console.log(pc.dim(`  Kept  : ${r.keptItemsEn}`));
        if (r.configPath) console.log(pc.dim(`  Config: ${r.configPath}`));
        if (r.cleanupCommand) console.log(pc.cyan(`  Clean : ${r.cleanupCommand}`));
        console.log('');
      }
    } finally {
      service.close();
    }
  });

program
  .command('disk')
  .description('Audit Read-Only disk usage across all harnesses')
  .option('--harness <id>', 'Filter output to one harness')
  .option('--top <n>', 'Number of largest files/dirs to show', '15')
  .option('--cached', 'Use cached report if available instead of rescanning')
  .option('--json', 'Output JSON')
  .action(async (opts, cmd) => {
    const service = openService(cmd);
    try {
      const top = Number(opts.top);
      const report = await service.getDiskReport({
        refresh: !opts.cached,
        topFilesLimit: opts.cached ? undefined : top,
        topDirsLimit: opts.cached ? undefined : top,
      });
      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }

      console.log(
        pc.bold('Disk Usage Audit') +
          pc.dim(` (Read-Only, ${report.cached ? 'cached' : `${report.durationMs}ms`})`),
      );
      console.log(
        `Total: ${pc.bold(formatBytes(report.totalBytes))} | Reclaimable (cache/logs): ${pc.yellow(formatBytes(report.reclaimableBytes))} | Reviewable (snapshots/.bak): ${pc.cyan(formatBytes(report.reviewableBytes))} | Runtime (tools/ext): ${pc.magenta(formatBytes(report.runtimeBytes))} | Core (chats/db/other): ${formatBytes(report.coreBytes)}`,
      );
      console.log(
        `Age: <30d ${formatBytes(report.ageBuckets.lt30d)} | 30-90d ${formatBytes(report.ageBuckets.d30to90)} | 90-180d ${formatBytes(report.ageBuckets.d90to180)} | >180d ${pc.red(formatBytes(report.ageBuckets.gt180d))}`,
      );

      console.log('\nBy Harness:');
      const list = opts.harness
        ? report.harnesses.filter((h) => h.harness === opts.harness)
        : report.harnesses;
      for (const h of list) {
        const ret =
          h.retention?.mode === 'auto_prune'
            ? pc.yellow(`auto-prune ${h.retention.days}d`)
            : pc.dim('unlimited');
        console.log(
          `  ${h.displayName.padEnd(20)} ${formatBytes(h.totalBytes).padStart(10)}  (reclaim ${formatBytes(h.reclaimableBytes).padStart(8)}, runtime ${formatBytes(h.runtimeBytes).padStart(8)}, ${h.totalFiles} files) [${ret}]`,
        );
      }

      const shownFiles = report.topFiles.slice(0, top);
      console.log(`\nTop ${shownFiles.length} Largest Files:`);
      for (const f of shownFiles) {
        const safeTag =
          f.safety === 'reclaimable'
            ? pc.yellow('[RECLAIM]')
            : f.safety === 'reviewable'
              ? pc.cyan('[REVIEW] ')
              : f.safety === 'runtime'
                ? pc.magenta('[RUNTIME]')
                : pc.dim('[CORE]   ');
        console.log(`  ${formatBytes(f.bytes).padStart(10)} ${safeTag} [${f.harness}] ${f.path}`);
      }
      if (report.warnings.length > 0) {
        console.log(pc.dim(`\nWarnings (skipped unreadable entries): ${report.warnings.length}`));
      }
    } finally {
      service.close();
    }
  });

program
  .command('export <sessionId>')
  .description('Export a session to Markdown with YAML frontmatter')
  .option('--out <dir>', 'Output directory (defaults to harness-atlas exports folder)')
  .option('--no-thinking', 'Exclude thinking blocks')
  .option('--no-tools', 'Exclude tool call details')
  .option('--json', 'Output JSON')
  .action((sessionId: string, opts, cmd) => {
    const service = openService(cmd);
    try {
      const res = service.exportSessions([sessionId], {
        outDir: opts.out ? String(opts.out) : undefined,
        includeThinking: opts.thinking !== false,
        includeTools: opts.tools !== false,
      });
      if (res.exported.length === 0) {
        console.error(res.failed[0]?.error ?? `Session not found: ${sessionId}`);
        process.exitCode = 1;
        return;
      }
      const item = res.exported[0];
      if (opts.json) {
        console.log(JSON.stringify(item, null, 2));
        return;
      }
      console.log(pc.green('Exported:') + ` ${item.filePath} (${formatBytes(item.bytes)})`);
    } finally {
      service.close();
    }
  });

program
  .command('clean')
  .description('Preview (Dry-Run by default) or safely move reclaimable files to OS Recycle Bin')
  .option('--tier <tier>', 'reclaimable | reviewable | all', 'reclaimable')
  .option('--harness <id>', 'Filter by harness id')
  .option('--execute', 'Actually move selected items to the OS Recycle Bin')
  .option('--export-first', 'Export any selected session transcripts to Markdown before moving')
  .option('--out <dir>', 'Markdown export directory when using --export-first')
  .option('--json', 'Output JSON')
  .action(async (opts, cmd) => {
    const service = openService(cmd);
    try {
      const tier = String(opts.tier ?? 'reclaimable');
      const { candidates } = service.getCleanupCandidates();
      const selectedIds = candidates
        .filter((c) => {
          if (opts.harness && c.harness !== opts.harness) return false;
          if (tier === 'reclaimable') return c.tier === 'reclaimable';
          if (tier === 'reviewable') return c.tier === 'reviewable';
          return c.tier === 'reclaimable' || c.tier === 'reviewable';
        })
        .map((c) => c.id);

      if (!opts.execute) {
        const plan = service.planCleanup(selectedIds);
        if (opts.json) {
          console.log(JSON.stringify({ dryRun: true, plan }, null, 2));
          return;
        }
        console.log(pc.bold('Guided Safe Cleanup — Dry-Run Preview') + pc.dim(' (no files modified)'));
        console.log(
          `Candidates (${plan.items.length}): total ${pc.yellow(formatBytes(plan.totalBytes))} (${plan.totalFiles} files)\n`,
        );
        for (const item of plan.items) {
          const tag = item.tier === 'reclaimable' ? pc.yellow('[RECLAIM]') : pc.cyan('[REVIEW] ');
          console.log(`  ${formatBytes(item.bytes).padStart(9)} ${tag} [${item.harness}] ${item.titleEn}`);
          for (const p of item.paths) console.log(pc.dim(`             ${p}`));
        }
        if (plan.blocked.length > 0) {
          console.log(pc.dim(`\nProtected/skipped: ${plan.blocked.length}`));
        }
        console.log(
          pc.cyan('\nDry-run only. Re-run with --execute to move these items to the OS Recycle Bin.'),
        );
        return;
      }

      const result = await service.executeCleanup({
        candidateIds: selectedIds,
        exportSessionsFirst: Boolean(opts.exportFirst),
        exportDir: opts.out ? String(opts.out) : undefined,
      });

      if (opts.json) {
        console.log(JSON.stringify({ dryRun: false, result }, null, 2));
        return;
      }
      console.log(
        pc.green('Cleanup complete:') +
          ` moved ${result.moved.length} item(s) to Recycle Bin (${formatBytes(result.bytesFreed)}).`,
      );
      if (result.failed.length > 0) {
        console.log(pc.red(`Failed: ${result.failed.length}`));
        for (const f of result.failed) console.log(pc.dim(`  ${f.path}: ${f.error}`));
      }
    } finally {
      service.close();
    }
  });

await program.parseAsync(process.argv);
