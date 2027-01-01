import { splitCitations } from './research.ts';
import { researchSegments, type ResearchSegment } from './researchText.ts';
import { parseRichText, parseWithSpans, serializeRichText, type RichNode } from './richText.ts';
import { splitWikilinks } from './vaults.ts';

/**
 * Research notes are ordinary Markdown files that Obsidian and the agent also read, so blank lines separate paragraphs
 * here (in the other notes of Waystation every line stands for itself). While a note is edited, its tables, equations and
 * visuals are blocks of their own that are saved exactly as they were written, and links and citations are never escaped.
 */

/** A block kept as written: `attrs.source` holds its Markdown. */
export const EMBED = 'researchEmbed';
/** An equation inside a line. */
export const INLINE_MATH = 'researchMath';

const isEmpty = (node: RichNode): boolean => node.type === 'paragraph' && !node.content?.length;
const isPlainLine = (node: RichNode | undefined): node is RichNode => node?.type === 'paragraph' && !!node.content?.length && !node.attrs?.indent;

/** A list item always starts with a line of text, which is empty when it holds only, say, a code block. */
const isItem = (node: RichNode): boolean => node.type === 'listItem' || node.type === 'taskItem';
const withFirstLine = (nodes: RichNode[]): RichNode[] => (nodes[0]?.type === 'paragraph' ? nodes : [{ type: 'paragraph' }, ...nodes]);

/** `lines`: where a block was in the text. */
type Placed = RichNode & { readonly lines?: readonly [from: number, to: number] };

/** Lines without a blank one between them become one paragraph, and blank lines disappear into the space around it. */
function paragraphs(nodes: readonly Placed[]): Placed[] {
  const out: Placed[] = [];
  nodes.forEach((raw, i) => {
    if (isEmpty(raw)) return;
    const node = raw.content && raw.type !== 'paragraph' && raw.type !== 'heading' && raw.type !== 'codeBlock' ? { ...raw, content: isItem(raw) ? withFirstLine(paragraphs(raw.content)) : paragraphs(raw.content) } : raw;
    const last = out.at(-1);
    if (isPlainLine(node) && isPlainLine(nodes[i - 1]) && isPlainLine(last)) out[out.length - 1] = { ...last, content: [...last.content!, { type: 'hardBreak' }, ...node.content!], ...(node.lines && last.lines ? { lines: [last.lines[0], node.lines[1]] as const } : {}) };
    else out.push(node);
  });
  return out.length ? out : [{ type: 'paragraph' }];
}

/** The reverse: an empty line between paragraphs, so they stay apart in the file. */
const separated = (nodes: readonly RichNode[]): RichNode[] => nodes.filter((node) => !isEmpty(node)).flatMap((node, i, all): RichNode[] => {
  const next = node.content && node.type !== 'paragraph' && node.type !== 'heading' && node.type !== 'codeBlock' ? { ...node, content: isItem(node) ? withFirstLine(separated(node.content)) : separated(node.content) } : node;
  return next.type === 'paragraph' && all[i - 1]?.type === 'paragraph' ? [{ type: 'paragraph' }, next] : [next];
});

const CALLOUT = /^\[!([a-z]{2,20})\][+-]?[ \t]*/i;

/** `> [!note] Title`, as Obsidian writes a callout. */
function callouts(node: RichNode): RichNode {
  const content = node.content?.map(callouts);
  const first = node.type === 'blockquote' ? content?.[0] : undefined;
  const mark = CALLOUT.exec(first?.content?.[0]?.text ?? '');
  if (!content || !first?.content || !mark) return content ? { ...node, content } : node;
  const kind = mark[1]!.toLowerCase();
  const end = first.content.findIndex((child) => child.type === 'hardBreak');
  const line = first.content.slice(0, end < 0 ? undefined : end).map((child) => child.text ?? '').join('').slice(mark[0].length).trim();
  const rest = end < 0 ? [] : [{ ...first, content: first.content.slice(end + 1) }];
  return { ...node, attrs: { callout: kind, title: line || kind[0]!.toUpperCase() + kind.slice(1) }, content: [...rest, ...content.slice(1)] };
}

/** Text of a reply or a note, for reading. */
export const parseResearchText = (text: string): RichNode => { const doc = parseRichText(text); return callouts({ ...doc, content: paragraphs(doc.content ?? []) }); };

// ---- editing ----

/** Code spans and web links first, so nothing inside them is touched. The rest is an equation, a link, a citation, a callout's mark or an escape such as `\\[` or the `\\\\` of an equation in a quote. */
const KEPT = /(`[^`\n]*`|(?<!\[)\[[^\][\n]*\]\([^()\n]*\))|((?<!\\)\$\$[^$\n]+\$\$|(?<!\\)\$(?!\s)[^$\n]*[^$\s\\]\$(?!\d)|\\\((?:(?!\\\)).)+\\\))|(\[\[[^\][\n]{1,700}\]\]|\[[SW]\d{1,4}[^\][\n]{0,40}\]|\[![a-z]{2,20}\][+-]?|\\[!-)+-/:-@[-^{-}])/gi;
/** Private-use characters: ordinary text does not contain them. */
const MARK = /\uE004(\d+)\uE005/g;
const BLOCK_MARK = /^\uE006(\d+)\uE007$/;

const mapText = (nodes: readonly RichNode[], change: (node: RichNode) => RichNode[]): RichNode[] =>
  nodes.flatMap((node) => (node.type === 'codeBlock' ? [node] : node.type === 'text' || node.type === INLINE_MATH ? change(node) : [node.content ? { ...node, content: mapText(node.content, change) } : node]));

const mapCode = (node: RichNode, change: (text: string) => string): RichNode => (node.type === 'codeBlock'
  ? { ...node, ...(node.content ? { content: node.content.map((child) => ({ ...child, text: change(child.text ?? '') })) } : {}) }
  : node.content ? { ...node, content: node.content.map((child) => mapCode(child, change)) } : node);

/** What each block of a note was written as, by the way this file would write it itself. */
type Sources = Map<string, string | undefined>;

/** An unfinished code block would swallow whatever is written after it. */
const standsAlone = (source: string): boolean => { const last = parseRichText(`${source}\n\nx`).content?.at(-1); return last?.type === 'paragraph' && last.content?.[0]?.text === 'x'; };

/** A note's text as the editor's document. Fills `sources`, when given. */
export function parseResearchNote(markdown: string, sources?: Sources): RichNode {
  const kept: string[] = [];
  const blocks: ResearchSegment[] = [];
  const text = researchSegments(markdown.replace(/[\uE000-\uE007]/g, '')).map((segment) => {
    if (segment.kind === 'code') return segment.source;
    if (segment.kind !== 'text') { blocks.push(segment); return `\uE006${blocks.length - 1}\uE007`; }
    return segment.source.replace(KEPT, (whole, skip?: string) => { if (skip) return whole; kept.push(whole); return `\uE004${kept.length - 1}\uE005`; });
  }).join('\n\n');
  const asWritten = (value: string): string => value.replace(MARK, (_, i: string) => kept[Number(i)]!).replace(/\uE006(\d+)\uE007/g, (_, i: string) => blocks[Number(i)]!.source);
  // Code shows and keeps exactly what was written, markers and all.
  const { doc, lines, spans } = parseWithSpans(text);
  const placed = (doc.content ?? []).map((node, i): Placed => ({ ...mapCode(node, asWritten), lines: spans[i] }));
  const read = paragraphs(placed).map(({ lines: span, ...node }) => ({ span, node }));
  const toDocument = (node: RichNode): RichNode => {
    const block = node.type === 'paragraph' ? BLOCK_MARK.exec(node.content?.[0]?.text ?? '') : null;
    if (block) return { type: EMBED, attrs: { ...blocks[Number(block[1])]! } };
    return mapText([node], (child) => (child.text ?? '').split(MARK).flatMap((part, i): RichNode[] => {
      const value = i % 2 ? kept[Number(part)]! : part;
      if (!value) return [];
      return [i % 2 && /^(\$|\\\()/.test(value) ? { type: INLINE_MATH, attrs: { source: value } } : { ...child, text: value }];
    }))[0]!;
  };
  return { type: 'doc', content: read.map(({ span, node }) => {
    const block = toDocument(node);
    if (sources && span && block.type !== EMBED) {
      const key = writeNoteBlock(block);
      const source = asWritten(lines.slice(...span).join('\n')).replace(/\s+$/, '');
      // Two blocks written differently that come out the same: then neither is certain.
      sources.set(key, standsAlone(source) && (!sources.has(key) || sources.get(key) === source) ? source : undefined);
    }
    return block;
  }) };
}

const isCode = (node: RichNode): boolean => !!node.marks?.some((mark) => mark.type === 'code' || mark.type === 'link');

function writeNoteBlock(node: RichNode): string {
  if (node.type === EMBED) return String(node.attrs?.source ?? '');
  const kept: string[] = [];
  const keep = (value: string): string => { kept.push(value); return `\uE004${kept.length - 1}\uE005`; };
  const content = mapText([node], (child) => {
    if (child.type === INLINE_MATH) return [{ type: 'text', text: keep(String(child.attrs?.source ?? '')) }];
    return [isCode(child) ? child : { ...child, text: (child.text ?? '').replace(KEPT, (whole, skip?: string, math?: string) => (skip || math ? whole : keep(whole))) }];
  });
  return serializeRichText({ type: 'doc', content: separated(content) }).replace(MARK, (_, index: string) => kept[Number(index)] ?? '');
}

/** The document as Markdown. A block found in `sources` has not been edited, and is written exactly as it was. */
export const serializeResearchNote = (doc: RichNode, sources?: Sources): string => (doc.content ?? []).filter((node) => !isEmpty(node))
  .map((node) => { const written = writeNoteBlock(node); return sources?.get(written) ?? written; }).join('\n\n');

/** Reading and writing for one open note, so that only the blocks the person edits are written anew. */
export function noteFormat(): { readonly parse: (text: string) => RichNode; readonly serialize: (doc: RichNode) => string } {
  const sources: Sources = new Map();
  return { parse: (text) => parseResearchNote(text, sources), serialize: (doc) => serializeResearchNote(doc, sources) };
}

// ---- the parts of a note ----

export const NOTE_PROPERTIES = /^\uFEFF?---\r?\n(?:[^\r\n]*\r?\n)*?---[ \t]*(?:\r?\n|$)/;

export interface NoteParts {
  /** Properties and the title's line, with the blank lines after them, exactly as in the file. */
  readonly head: string;
  /** Undefined when the note starts with text instead of a heading. */
  readonly title?: string;
  readonly body: string;
  readonly properties: readonly { readonly name: string; readonly value: string }[];
}

export function noteParts(content: string): NoteParts {
  const block = NOTE_PROPERTIES.exec(content)?.[0] ?? '';
  const title = /^\s*#{1,3}[ \t]+([^\r\n]*)(?:\r?\n|$)(?:[ \t]*\r?\n)*/.exec(content.slice(block.length));
  const head = block + (title?.[0] ?? /^(?:[ \t]*\r?\n)*/.exec(content.slice(block.length))![0]);
  const properties = [...block.matchAll(/^([\w -]{1,40}):[ \t]*(.+?)[ \t]*\r?$/gm)].map(([, name, value]) => ({ name: name!, value: value!.replace(/^\[(.*)\]$/, '$1').replace(/^"(.*)"$/, '$1').replace(/\\"/g, '"') }));
  return { head, ...(title ? { title: title[1]!.trim() } : {}), body: content.slice(head.length), properties };
}

/** What stays above the text while a note is edited, ready for text to follow it. Taken once, so a heading typed first is not taken for the title. */
export const editableHead = (content: string): string => { const { head, title } = noteParts(content); return head && (title !== undefined || !head.endsWith('\n')) ? `${head.trimEnd()}\n\n` : head; };
/** The part of `content` under `head`. */
export const bodyUnder = (content: string, head: string): string => (content.startsWith(head) ? content.slice(head.length) : noteParts(content).body);

export const wordCount = (text: string): number => text.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu)?.length ?? 0;

/** Text pieces that look like controls: citations and `[[links]]`. */
export interface LinkPart { readonly text: string; readonly from: number; readonly kind: 'cite' | 'wiki' }
export function linkParts(text: string): LinkPart[] {
  let at = 0;
  const cites = splitCitations(text).flatMap((part): LinkPart[] => { const from = at; at += part.text.length; return part.source ? [{ text: part.text, from, kind: 'cite' }] : []; });
  const wikis = splitWikilinks(text).some((part) => part.target) ? [...text.matchAll(/\[\[[^\][\n]{1,700}\]\]/g)].map((match): LinkPart => ({ text: match[0], from: match.index, kind: 'wiki' })) : [];
  return [...cites, ...wikis];
}
