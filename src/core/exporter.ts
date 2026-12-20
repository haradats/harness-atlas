import fs from 'node:fs';
import path from 'node:path';
import type { SessionDetail } from './types.js';

function yamlQuote(val: string): string {
  return JSON.stringify(val);
}

function slugifyFilename(input: string, maxLen = 40): string {
  const slug = input
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (!slug) return 'session';
  return slug.slice(0, maxLen);
}

export interface MarkdownExportOptions {
  includeThinking?: boolean;
  includeTools?: boolean;
}

export function renderSessionMarkdown(
  detail: SessionDetail,
  opts: MarkdownExportOptions = {},
): string {
  const s = detail.session;
  const includeThinking = opts.includeThinking !== false;
  const includeTools = opts.includeTools !== false;

  const frontmatter: string[] = [
    '---',
    `id: ${yamlQuote(s.id)}`,
    `harness: ${yamlQuote(s.harness)}`,
    ...(s.variant ? [`variant: ${yamlQuote(s.variant)}`] : []),
    `title: ${yamlQuote(s.title)}`,
    ...(s.projectName ? [`project: ${yamlQuote(s.projectName)}`] : []),
    ...(s.projectPath ? [`project_path: ${yamlQuote(s.projectPath)}`] : []),
    ...(s.gitBranch ? [`git_branch: ${yamlQuote(s.gitBranch)}`] : []),
    ...(s.model ? [`model: ${yamlQuote(s.model)}`] : []),
    `created_at: ${yamlQuote(new Date(s.createdAt).toISOString())}`,
    `updated_at: ${yamlQuote(new Date(s.updatedAt).toISOString())}`,
    `message_count: ${s.messageCount}`,
    `source_path: ${yamlQuote(s.sourcePath)}`,
    ...(s.resumeCommand ? [`resume_command: ${yamlQuote(s.resumeCommand)}`] : []),
    `exported_at: ${yamlQuote(new Date().toISOString())}`,
    '---',
    '',
    `# ${s.title}`,
    '',
  ];

  const blocks: string[] = [frontmatter.join('\n')];

  for (const m of detail.messages) {
    const roleTitle = m.role.toUpperCase();
    const metaParts = [`#${m.seq}`];
    if (m.model) metaParts.push(m.model);
    if (m.timestamp) metaParts.push(new Date(m.timestamp).toISOString());

    blocks.push(`## ${roleTitle} (${metaParts.join(' · ')})`);
    blocks.push('');

    if (includeThinking && m.thinking) {
      blocks.push('<details>');
      blocks.push(`<summary>Thinking (${m.thinking.length} chars)</summary>`);
      blocks.push('');
      blocks.push(m.thinking);
      blocks.push('');
      blocks.push('</details>');
      blocks.push('');
    }

    if (m.content) {
      blocks.push(m.content);
      blocks.push('');
    }

    if (includeTools && m.toolCalls && m.toolCalls.length > 0) {
      for (const tc of m.toolCalls) {
        blocks.push('<details>');
        blocks.push(`<summary>Tool: ${tc.name}${tc.isError ? ' (ERROR)' : ''}</summary>`);
        blocks.push('');
        if (tc.input) {
          blocks.push('**Input**');
          blocks.push('```text');
          blocks.push(tc.input);
          blocks.push('```');
        }
        if (tc.output) {
          blocks.push('**Output**');
          blocks.push('```text');
          blocks.push(tc.output);
          blocks.push('```');
        }
        blocks.push('');
        blocks.push('</details>');
        blocks.push('');
      }
    }
  }

  return blocks.join('\n').trimEnd() + '\n';
}

export function buildExportFilename(detail: SessionDetail): string {
  const s = detail.session;
  const dateStr = new Date(s.updatedAt || Date.now()).toISOString().slice(0, 10);
  const slug = slugifyFilename(s.title);
  const shortId = s.nativeId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'id';
  return `${dateStr}_${s.harness}_${slug}_${shortId}.md`;
}

export function exportSessionToFile(
  detail: SessionDetail,
  outDir: string,
  opts: MarkdownExportOptions = {},
): { filePath: string; bytes: number } {
  fs.mkdirSync(outDir, { recursive: true });
  const md = renderSessionMarkdown(detail, opts);
  const filePath = path.join(outDir, buildExportFilename(detail));
  fs.writeFileSync(filePath, md, 'utf8');
  return { filePath, bytes: Buffer.byteLength(md, 'utf8') };
}
