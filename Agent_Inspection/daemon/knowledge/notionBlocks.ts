/**
 * Plain conversion between Markdown-like text and Notion blocks. Deliberately small: headings, bullets,
 * numbered items, to-dos, quotes, code fences, dividers and paragraphs. Rich formatting is kept as plain text.
 */

/** Notion's rich_text content limit per text object. */
const MAX_TEXT = 2000;
/** Notion accepts at most 100 children per append/create request. */
export const MAX_BLOCKS = 100;

type RichText = { type: 'text'; text: { content: string } };
export type NotionBlock = Record<string, unknown> & { object: 'block'; type: string };

const rich = (content: string): RichText[] => {
  const parts: RichText[] = [];
  for (let i = 0; i < content.length; i += MAX_TEXT) parts.push({ type: 'text', text: { content: content.slice(i, i + MAX_TEXT) } });
  return parts.length ? parts : [{ type: 'text', text: { content: '' } }];
};

const block = (type: string, body: Record<string, unknown>): NotionBlock => ({ object: 'block', type, [type]: body });

function lineBlock(line: string): NotionBlock {
  const heading = /^(#{1,3})\s+(.*)$/.exec(line);
  if (heading) return block(`heading_${heading[1].length}`, { rich_text: rich(heading[2]) });
  const todo = /^\s*[-*]\s+\[([ xX])\]\s+(.*)$/.exec(line);
  if (todo) return block('to_do', { rich_text: rich(todo[2]), checked: todo[1] !== ' ' });
  const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
  if (bullet) return block('bulleted_list_item', { rich_text: rich(bullet[1]) });
  const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
  if (numbered) return block('numbered_list_item', { rich_text: rich(numbered[1]) });
  const quote = /^>\s?(.*)$/.exec(line);
  if (quote) return block('quote', { rich_text: rich(quote[1]) });
  if (/^(-{3,}|\*{3,})$/.test(line.trim())) return block('divider', {});
  return block('paragraph', { rich_text: rich(line) });
}

/** Converts text to at most 100 blocks; the overflow is replaced by a note so nothing is cut silently. */
export function textToBlocks(text: string): NotionBlock[] {
  const blocks: NotionBlock[] = [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const fence = /^```(\w*)\s*$/.exec(lines[i]);
    if (fence) {
      const code: string[] = [];
      while (++i < lines.length && !/^```\s*$/.test(lines[i])) code.push(lines[i]);
      blocks.push(block('code', { rich_text: rich(code.join('\n')), language: fence[1] || 'plain text' }));
      continue;
    }
    if (lines[i].trim()) blocks.push(lineBlock(lines[i]));
  }
  if (blocks.length <= MAX_BLOCKS) return blocks;
  return [...blocks.slice(0, MAX_BLOCKS - 1), block('paragraph', { rich_text: rich('… (shortened: Notion accepts 100 blocks per request)') })];
}

const plain = (value: unknown): string => (Array.isArray(value)
  ? value.map((item) => (item && typeof item === 'object' && typeof (item as { plain_text?: unknown }).plain_text === 'string' ? (item as { plain_text: string }).plain_text : '')).join('')
  : '');

function blockText(item: Record<string, unknown>): string {
  const type = String(item.type ?? '');
  const body = (item[type] ?? {}) as Record<string, unknown>;
  const text = plain(body.rich_text);
  switch (type) {
    case 'heading_1': return `# ${text}`;
    case 'heading_2': return `## ${text}`;
    case 'heading_3': return `### ${text}`;
    case 'bulleted_list_item': return `- ${text}`;
    case 'numbered_list_item': return `1. ${text}`;
    case 'to_do': return `- [${body.checked ? 'x' : ' '}] ${text}`;
    case 'quote': case 'callout': return `> ${text}`;
    case 'code': return `\`\`\`${typeof body.language === 'string' && body.language !== 'plain text' ? body.language : ''}\n${text}\n\`\`\``;
    case 'divider': return '---';
    case 'child_page': return `[[${String(body.title ?? 'page')}]]`;
    default: return text;
  }
}

/** Top-level blocks (as returned by GET /v1/blocks/{id}/children) to Markdown. Nested children are not fetched. */
export function blocksToMarkdown(response: unknown): string {
  const results = response && typeof response === 'object' && Array.isArray((response as { results?: unknown }).results)
    ? (response as { results: Record<string, unknown>[] }).results : [];
  return results.map(blockText).join('\n\n').trim();
}

/** The title of a page or database row: the text of its one "title" property. */
export function pageTitle(page: unknown): string {
  const properties = page && typeof page === 'object' ? (page as { properties?: Record<string, { type?: string; title?: unknown }> }).properties ?? {} : {};
  const title = Object.values(properties).find((property) => property?.type === 'title');
  return plain(title?.title).trim() || 'Untitled';
}

export interface DoneProperty { readonly name: string; readonly kind: 'checkbox' | 'status'; readonly done: boolean }

/** A row's completion property: a checkbox, or a status whose value reads Done/Complete. */
export function doneProperty(page: unknown): DoneProperty | undefined {
  const properties = page && typeof page === 'object' ? (page as { properties?: Record<string, Record<string, unknown>> }).properties ?? {} : {};
  const entries = Object.entries(properties);
  const checkbox = entries.find(([, property]) => property?.type === 'checkbox');
  if (checkbox) return { name: checkbox[0], kind: 'checkbox', done: checkbox[1].checkbox === true };
  const status = entries.find(([, property]) => property?.type === 'status');
  if (!status) return undefined;
  const value = String((status[1].status as { name?: unknown } | null)?.name ?? '');
  return { name: status[0], kind: 'status', done: /^(done|complete(d)?|finished|closed)$/i.test(value) };
}
