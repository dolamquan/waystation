import type { ReviewRecord } from '../review/service.ts';

/** "2026-11-25 Bolt review": sortable in a vault folder or a Notion page list. */
export function reviewTitle(record: ReviewRecord): string {
  const day = new Date(record.approvedAt).toISOString().slice(0, 10);
  return `${day} ${record.agentName} review`;
}

const quote = (text: string): string => text.split('\n').map((line) => `> ${line}`).join('\n');
const yamlText = (text: string): string => `"${text.replace(/["\\\r\n]/g, ' ')}"`;

function section(title: string, body: readonly string[]): string[] {
  return body.length ? ['', `## ${title}`, '', ...body] : [];
}

/** The review record as a Markdown note, with YAML front matter Obsidian can query. */
export function reviewMarkdown(record: ReviewRecord): string {
  const added = record.files.reduce((sum, file) => sum + file.additions, 0);
  const removed = record.files.reduce((sum, file) => sum + file.deletions, 0);
  const lines = [
    '---',
    'type: agent-review',
    `agent: ${yamlText(record.agentName)}`,
    `vendor: ${yamlText(record.vendor)}`,
    `project: ${yamlText(record.project)}`,
    `approved: ${new Date(record.approvedAt).toISOString()}`,
    `files: ${record.files.length}`,
    'tags: [waystation, review]',
    '---',
    '',
    `# ${reviewTitle(record)}`,
    '',
    `Approved ${new Date(record.approvedAt).toISOString().replace('T', ' ').slice(0, 16)} UTC · ${record.scopeLabel} · ${record.files.length} files (+${added} −${removed})`,
    ...section('Request', record.prompt ? [quote(record.prompt)] : []),
    ...section('Agent summary', record.summary ? [quote(record.summary)] : []),
    ...section('Reviewer note', record.note ? [record.note] : []),
    ...section('Files', record.files.map((file) => `- \`${file.path}\` (${file.status}, +${file.additions} −${file.deletions})${file.flags.length ? ` — ${file.flags.join(', ')}` : ''}`)),
    ...section('Checks', record.checks.map((check) => `- [${check.outcome === 'passed' ? 'x' : ' '}] \`${check.command}\` — ${check.outcome}`)),
    ...section('Evidence warnings', record.evidence.map((warning) => `- ${warning}`)),
    ...section('Review comments sent', record.comments.map((comment) => `- \`${comment.path}:${comment.line}\` ${comment.body.replace(/\n+/g, ' ')}`)),
  ];
  return `${lines.join('\n')}\n`;
}
