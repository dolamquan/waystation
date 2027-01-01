/*
 * Formatted text for canvas notes, text, shapes and Note tiles. It is stored as Markdown, so agents read and write the
 * same text the person formats. Unlike a general Markdown reader, every line stands for itself: plain notes look exactly
 * as they were typed, and anything not understood here (tables, HTML) stays as literal text instead of being dropped.
 *
 * The JSON shape is the editor's (Tiptap/ProseMirror) document. Additions to Markdown: <u> for underline,
 * <font face="Georgia"> for text in another font, and leading tabs for an indented paragraph.
 */

export type RichMarkName = 'bold' | 'italic' | 'strike' | 'underline' | 'code' | 'link' | 'font';
/** The fonts text can have; any other name stays literal text. */
export const RICH_FONTS = ['Geist', 'Arial', 'Verdana', 'Georgia', 'Times New Roman', 'Geist Mono'] as const;
export type RichFont = (typeof RICH_FONTS)[number];
export const richFont = (value: unknown): RichFont | undefined => RICH_FONTS.find((font) => typeof value === 'string' && font.toLowerCase() === value.toLowerCase());
export interface RichMark { readonly type: string; readonly attrs?: Readonly<Record<string, unknown>> }
export interface RichNode {
  readonly type: string;
  readonly attrs?: Readonly<Record<string, unknown>>;
  readonly content?: readonly RichNode[];
  readonly marks?: readonly RichMark[];
  readonly text?: string;
}
/** A stretch of text with one set of marks. `link` holds the address and `font` the font's name. */
export interface RichRun { readonly text: string; readonly marks: Readonly<Partial<Record<RichMarkName, string>>> }

export const MAX_INDENT = 8;
const MAX_DEPTH = 12;
const MARK_ORDER: readonly RichMarkName[] = ['link', 'font', 'bold', 'italic', 'strike', 'underline', 'code'];

/** Only addresses that are safe to open; anything else stays plain text. */
export const safeHref = (value: unknown): value is string => typeof value === 'string' && /^(https?:\/\/|mailto:)[^\s]+$/i.test(value);

/* ---------- Inline text ---------- */

type Marks = RichRun['marks'];
const PUNCTUATION = /[!-/:-@[-`{-~]/;
const BARE_URL = /^https?:\/\/[^\s<>()[\]\\]*[^\s<>()[\]\\.,;:!?'"*_~`]/i;
const LINK = /^\[((?:\\.|[^\]\\])+)\]\(([^\s()]+)\)/;
const TAGS: Readonly<Record<string, RichMarkName>> = { u: 'underline', b: 'bold', strong: 'bold', i: 'italic', em: 'italic', s: 'strike', del: 'strike' };
const isWord = (char: string | undefined): boolean => char !== undefined && /[\p{L}\p{N}_]/u.test(char);
const isSpace = (char: string | undefined): boolean => char === undefined || /\s/.test(char);

/** Joins neighbours with the same marks, so equal text always has one representation. */
function merge(runs: readonly RichRun[]): RichRun[] {
  const key = (marks: Marks) => MARK_ORDER.map((name) => marks[name] ?? '').join('\u0000');
  const out: RichRun[] = [];
  for (const run of runs) {
    if (!run.text) continue;
    const last = out.at(-1);
    if (last && key(last.marks) === key(run.marks)) out[out.length - 1] = { ...last, text: last.text + run.text };
    else out.push(run);
  }
  return out;
}

/** Where the delimiter that opened just before `from` closes, or -1. */
function closing(text: string, delimiter: string, from: number): number {
  const char = delimiter[0]!;
  let i = from;
  while (i < text.length) {
    if (text[i] === '\\') { i += 2; continue; }
    if (text[i] === '`') { const end = text.indexOf('`', i + 1); i = end < 0 ? i + 1 : end + 1; continue; }
    if (text[i] !== char) { i += 1; continue; }
    let run = 1;
    while (text[i + run] === char) run += 1;
    // A run of three closes an inner mark first and this one last; a double inside a single belongs to the inner mark.
    const fits = delimiter.length === 2 ? run >= 2 : run === 1 || run === 3;
    const at = i + run - delimiter.length;
    if (fits && at > from && !isSpace(text[i - 1]) && (char !== '_' || !isWord(text[i + run]))) return at;
    i += run;
  }
  return -1;
}

/** Where `</name>` closes a tag, or -1. An escaped one (`\\</u>`) is text the person typed. */
function closingTag(text: string, name: string): number {
  for (const match of text.matchAll(new RegExp(`</${name}>`, 'gi'))) {
    let slashes = 0;
    while (text[match.index - 1 - slashes] === '\\') slashes += 1;
    if (slashes % 2 === 0) return match.index;
  }
  return -1;
}

export function parseInlineRuns(text: string, marks: Marks = {}, depth = 0): RichRun[] {
  const runs: RichRun[] = [];
  let plain = '';
  const flush = () => { if (plain) runs.push({ text: plain, marks }); plain = ''; };
  const nested = (inner: string, name: RichMarkName, value = 'on') => { flush(); runs.push(...parseInlineRuns(inner, { ...marks, [name]: value }, depth + 1)); };
  /** Openers already searched for without finding their end: later ones have none either. Keeps a line of stray `*` from taking quadratic time. */
  const unclosed = new Set<string>();
  const lastLink = text.lastIndexOf('](');
  let i = 0;
  while (i < text.length) {
    const char = text[i]!, rest = text.slice(i);
    if (char === '\\' && PUNCTUATION.test(text[i + 1] ?? '')) { plain += text[i + 1]; i += 2; continue; }
    if (depth < MAX_DEPTH) {
      if (char === '`' && !unclosed.has(char)) {
        const end = text.indexOf('`', i + 1);
        if (end < 0) unclosed.add(char);
        if (end > i + 1) { flush(); runs.push({ text: text.slice(i + 1, end), marks: { ...marks, code: 'on' } }); i = end + 1; continue; }
      }
      if (char === '<') {
        const face = /^<font face="([\w ]{1,40})">/i.exec(rest);
        const font = face && richFont(face[1]);
        const fontEnd = font && !unclosed.has('</font>') ? closingTag(rest, 'font') : -1;
        if (font && fontEnd < 0) unclosed.add('</font>');
        if (font && fontEnd > face[0].length) { nested(rest.slice(face[0].length, fontEnd), 'font', font); i += fontEnd + '</font>'.length; continue; }
        const open = /^<(u|b|strong|i|em|s|del)>/i.exec(rest);
        const close = open ? `</${open[1]!.toLowerCase()}>` : '';
        const end = open && !unclosed.has(close) ? closingTag(rest, open[1]!) : -1;
        if (open && end < 0) unclosed.add(close);
        if (open && end > open[0].length) { nested(rest.slice(open[0].length, end), TAGS[open[1]!.toLowerCase()]!); i += end + open[0].length + 1; continue; }
      }
      if (!marks.link) {
        const link = char === '[' && i < lastLink ? LINK.exec(rest) : null;
        if (link && safeHref(link[2])) { nested(link[1]!, 'link', link[2]); i += link[0].length; continue; }
        const url = (char === 'h' || char === 'H') && !isWord(text[i - 1]) ? BARE_URL.exec(rest) : null;
        if (url) { flush(); runs.push({ text: url[0], marks: { ...marks, link: url[0] } }); i += url[0].length; continue; }
      }
      const delimiter = rest.startsWith('**') ? '**' : rest.startsWith('__') ? '__' : rest.startsWith('~~') ? '~~' : char === '*' || char === '_' ? char : undefined;
      if (delimiter && !unclosed.has(delimiter) && !isSpace(text[i + delimiter.length]) && (char !== '_' || !isWord(text[i - 1]))) {
        const end = closing(text, delimiter, i + delimiter.length);
        if (end > 0) {
          nested(text.slice(i + delimiter.length, end), delimiter === '~~' ? 'strike' : delimiter.length === 2 ? 'bold' : 'italic');
          i = end + delimiter.length; continue;
        }
        unclosed.add(delimiter);
      }
    }
    plain += char; i += 1;
  }
  flush();
  return merge(runs);
}

const same = (a: readonly RichRun[], b: readonly RichRun[]): boolean => a.length === b.length && a.every((run, i) =>
  run.text === b[i]!.text && MARK_ORDER.every((name) => run.marks[name] === b[i]!.marks[name]));

/** How marks are written: as Markdown, as Markdown with its characters escaped in the text, or as tags where Markdown is ambiguous. */
type Style = 'plain' | 'escaped' | 'tags';
const WRAP: Readonly<Partial<Record<RichMarkName, readonly [string, string]>>> = { bold: ['**', 'b'], italic: ['*', 'i'], strike: ['~~', 's'], underline: ['', 'u'] };
const escapeInline = (text: string): string => text.replace(/[\\`*_~[\]<]/g, '\\$&').replace(/:(?=\/\/)/g, '\\:');

function writeRuns(runs: readonly RichRun[], order: readonly RichMarkName[], style: Style): string {
  const [name, ...others] = order;
  if (!name) return runs.map((run) => (style === 'plain' || run.marks.code ? run.text : escapeInline(run.text))).join('');
  let out = '';
  for (let i = 0; i < runs.length;) {
    const value = runs[i]!.marks[name];
    let end = i + 1;
    while (end < runs.length && runs[end]!.marks[name] === value) end += 1;
    const group = runs.slice(i, end);
    const inner = writeRuns(group, others, style);
    if (value === undefined) out += inner;
    else if (name === 'code') out += `\`${inner}\``;
    else if (name === 'link') out += style === 'plain' && inner === value ? inner : `[${inner}](${value.replace(/\(/g, '%28').replace(/\)/g, '%29')})`;
    else if (name === 'font') out += `<font face="${value}">${inner}</font>`;
    else {
      const [mark, tag] = WRAP[name]!;
      out += mark && style !== 'tags' ? `${mark}${inner}${mark}` : `<${tag}>${inner}</${tag}>`;
    }
    i = end;
  }
  return out;
}

/** Bold on a trailing space cannot be written in Markdown and cannot be seen, so spaces around formatted text lose it. */
function trimMarks(runs: readonly RichRun[]): RichRun[] {
  return merge((['bold', 'italic', 'strike'] as const).reduce<readonly RichRun[]>((current, name) => {
    const without = (marks: Marks): Marks => { const { [name]: _dropped, ...rest } = marks; return rest; };
    return current.flatMap((run, i): RichRun[] => {
      if (!run.marks[name]) return [run];
      const starts = !current[i - 1]?.marks[name], ends = !current[i + 1]?.marks[name];
      const lead = starts ? /^\s*/.exec(run.text)![0] : '';
      const tail = ends && lead.length < run.text.length ? /\s*$/.exec(run.text)![0] : '';
      const core = run.text.slice(lead.length, run.text.length - tail.length);
      return [{ text: lead, marks: without(run.marks) }, { text: core, marks: run.marks }, { text: tail, marks: without(run.marks) }].filter((part) => part.text);
    });
  }, runs));
}

/** `guard` adjusts the start of the line, where some characters would begin another kind of block. */
export function serializeInlineRuns(input: readonly RichRun[], guard: (line: string) => string = (line) => line): string {
  const runs = trimMarks(input.map((run) => (run.marks.code && run.text.includes('`') ? { ...run, text: run.text.replaceAll('`', '\'') } : run)));
  // The lightest form that reads back as the same text, so ordinary writing never fills up with backslashes.
  for (const style of ['plain', 'escaped'] as const) {
    const out = guard(writeRuns(runs, MARK_ORDER, style));
    if (same(parseInlineRuns(out), runs)) return out;
  }
  return guard(writeRuns(runs, MARK_ORDER, 'tags'));
}

/** The text of a paragraph or heading as runs; a line break inside it becomes `\n`. */
export function runsOf(node: RichNode): RichRun[] {
  return merge((node.content ?? []).map((child): RichRun => {
    const marks = Object.fromEntries((child.marks ?? []).flatMap((mark): [string, string][] => {
      if (mark.type === 'link') return safeHref(mark.attrs?.href) ? [['link', mark.attrs.href]] : [];
      if (mark.type === 'font') { const font = richFont(mark.attrs?.face); return font ? [['font', font]] : []; }
      return MARK_ORDER.includes(mark.type as RichMarkName) ? [[mark.type, 'on']] : [];
    }));
    return { text: child.type === 'hardBreak' ? '\n' : child.text ?? '', marks: child.type === 'hardBreak' ? {} : marks };
  }));
}

const textNodes = (text: string): { content?: RichNode[] } => {
  const content = parseInlineRuns(text).map((run): RichNode => {
    const marks = MARK_ORDER.filter((name) => run.marks[name]).map((name): RichMark => (name === 'link' ? { type: name, attrs: { href: run.marks.link } } : name === 'font' ? { type: name, attrs: { face: run.marks.font } } : { type: name }));
    return { type: 'text', text: run.text, ...(marks.length ? { marks } : {}) };
  });
  return content.length ? { content } : {};
};

/* ---------- Blocks ---------- */

const HEADING = /^(#{1,6})\s+(.*)$/;
const RULE = /^([-*_])[ \t]*(?:\1[ \t]*){2,}$/;
/** Indented by up to three spaces: 1 the indent, 2 the marker, 3 the language and anything after it. */
export const FENCE = /^( {0,3})(`{3,}(?=[^`]*$)|~{3,}(?=[^~]*$))[ \t]*(.*?)\s*$/;
/** Whether this line ends the code block that `marker` opened. */
export const closesFence = (line: string, marker: string): boolean => { const text = line.trim(); return text.startsWith(marker) && !text.replaceAll(marker[0]!, ''); };
const QUOTE = /^>\s?(.*)$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(\s+)(.*)$/;
const TASK = /^\[([ xX])\]\s(.*)$/;
/** A paragraph starting like this would read back as another kind of block. */
const BLOCK_START = /^(#{1,6}\s|>|[-*+]\s|\d{1,9}[.)]\s|`{3}|~{3}|-{3,}\s*$|\*{3,}\s*$|_[ \t]*_[ \t]*_)/;

const blank = (line: string | undefined): boolean => line !== undefined && !line.trim();
const untab = (line: string): string => line.replace(/^\s+/, (space) => space.replaceAll('\t', '    '));
/** Takes up to `width` columns of space off a line, and leaves any other tabs as they are. */
function outdent(line: string, width: number): string {
  let at = 0, column = 0;
  for (; column < width && (line[at] === ' ' || line[at] === '\t'); at += 1) column += line[at] === '\t' ? 4 : 1;
  return ' '.repeat(Math.max(0, column - width)) + line.slice(at);
}
const LIST_TYPES = { bullet: 'bulletList', ordered: 'orderedList', task: 'taskList' } as const;
type ListKind = keyof typeof LIST_TYPES;

function readItem(line: string): { indent: number; kind: ListKind; width: number; start: number; checked: boolean; text: string } | undefined {
  const match = ITEM.exec(untab(line));
  if (!match || RULE.test(line.trim())) return undefined;
  const [, space, marker, , body] = match;
  const task = /\d/.test(marker!) ? null : TASK.exec(body!);
  return { indent: space!.length, kind: task ? 'task' : /\d/.test(marker!) ? 'ordered' : 'bullet', width: marker!.length + 1,
    start: Number.parseInt(marker!, 10) || 1, checked: task ? task[1] !== ' ' : false, text: task ? task[2]! : body! };
}

function readList(lines: readonly string[], from: number, depth: number): { node: RichNode; next: number } {
  const first = readItem(lines[from]!)!;
  const items: RichNode[] = [];
  let i = from;
  while (i < lines.length) {
    const item = readItem(lines[i]!);
    if (!item || item.kind !== first.kind || item.indent > first.indent + 1) break;
    i += 1;
    const startsWithCode = FENCE.test(item.text);
    const inside: string[] = startsWithCode ? [item.text] : [];
    /** The marker of a code block that is still open: blank lines in it do not end the item. */
    let fence = startsWithCode ? FENCE.exec(item.text)![2] : undefined;
    while (i < lines.length) {
      if (fence) {
        const code = lines[i]!;
        if (/^\S/.test(code)) break;
        if (closesFence(code, fence)) fence = undefined;
        inside.push(outdent(code, item.indent + item.width));
        i += 1; continue;
      }
      // One blank line may separate items or an item's own lines; two end the list.
      const at = blank(lines[i]) ? i + 1 : i;
      const line = lines[at];
      if (line === undefined || blank(line)) break;
      // A tab after a blank line is an indented paragraph of its own, not part of the item.
      if (at > i && line.startsWith('\t') && !readItem(line) && !FENCE.test(line.trim())) break;
      const flat = untab(line), space = flat.length - flat.trimStart().length;
      if (space < item.indent + 2) break;
      if (at > i) inside.push('');
      const text = flat.slice(Math.min(space, item.indent + item.width));
      // Also when it belongs to an item further in, which may start on this line.
      fence = FENCE.exec(readItem(text)?.text ?? text.trim())?.[2];
      inside.push(text);
      i = at + 1;
    }
    const nested = inside.length ? readBlocks(inside, depth + 1) : [];
    items.push({ type: item.kind === 'task' ? 'taskItem' : 'listItem', ...(item.kind === 'task' ? { attrs: { checked: item.checked } } : {}),
      content: [{ type: 'paragraph', ...(startsWithCode ? {} : textNodes(item.text)) }, ...nested] });
    const following = blank(lines[i]) ? lines[i + 1] : undefined;
    const next = following === undefined ? undefined : readItem(following);
    if (next && next.kind === first.kind && Math.abs(next.indent - first.indent) < 2) i += 1;
  }
  return { node: { type: LIST_TYPES[first.kind], ...(first.kind === 'ordered' ? { attrs: { start: first.start } } : {}), content: items }, next: i };
}

/** `spans`, when given, gets the lines each block was read from. */
function readBlocks(lines: readonly string[], depth = 0, spans?: (readonly [from: number, to: number])[]): RichNode[] {
  const blocks: RichNode[] = [];
  /** One blank line beside anything but a paragraph is only spacing; every other blank line is an empty paragraph. */
  let i = 0;
  const push = (node: RichNode, next: number) => { blocks.push(node); spans?.push([i, next]); i = next; if (blank(lines[i])) i += 1; };
  const special = (line: string | undefined): boolean => line !== undefined && depth < MAX_DEPTH
    && (HEADING.test(line) || RULE.test(line) || FENCE.test(line) || QUOTE.test(line) || readItem(line) !== undefined);
  while (i < lines.length) {
    const line = lines[i]!;
    if (!special(line)) {
      if (blank(line) && special(lines[i + 1]) && blocks.at(-1)?.type === 'paragraph') { i += 1; continue; }
      const indent = Math.min(MAX_INDENT, /^\t*/.exec(line)![0].length);
      blocks.push({ type: 'paragraph', ...(indent ? { attrs: { indent } } : {}), ...textNodes(line.slice(indent)) });
      spans?.push([i, i + 1]);
      i += 1;
      continue;
    }
    const heading = HEADING.exec(line), fence = FENCE.exec(line);
    if (heading) push({ type: 'heading', attrs: { level: heading[1]!.length }, ...textNodes(heading[2]!) }, i + 1);
    else if (RULE.test(line)) push({ type: 'horizontalRule' }, i + 1);
    else if (fence) {
      let end = i + 1;
      while (end < lines.length && !closesFence(lines[end]!, fence[2]!)) end += 1;
      const code = lines.slice(i + 1, end).map((text) => (fence[1] ? outdent(text, fence[1].length) : text)).join('\n');
      push({ type: 'codeBlock', attrs: { language: fence[3] || null }, ...(code ? { content: [{ type: 'text', text: code }] } : {}) }, end + 1);
    } else if (QUOTE.test(line)) {
      let end = i;
      while (end < lines.length && QUOTE.test(lines[end]!)) end += 1;
      push({ type: 'blockquote', content: readBlocks(lines.slice(i, end).map((quoted) => QUOTE.exec(quoted)![1]!), depth + 1) }, end);
    } else {
      const list = readList(lines, i, depth);
      push(list.node, list.next);
    }
  }
  return blocks.length ? blocks : [{ type: 'paragraph' }];
}

export const parseRichText = (markdown: string): RichNode => ({ type: 'doc', content: readBlocks(markdown.replace(/\r\n?/g, '\n').split('\n')) });

/** The document, and for each of its blocks the lines it was read from. */
export function parseWithSpans(markdown: string): { readonly doc: RichNode; readonly lines: readonly string[]; readonly spans: readonly (readonly [from: number, to: number])[] } {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const spans: (readonly [number, number])[] = [];
  return { doc: { type: 'doc', content: readBlocks(lines, 0, spans) }, lines, spans };
}

const oneLine = (node: RichNode): string => serializeInlineRuns(runsOf(node).map((run) => ({ ...run, text: run.text.replaceAll('\n', ' ') })));

/** Escapes the start of a paragraph line that would read back as a heading, list, quote, rule or code. */
function guardParagraph(text: string): string {
  const space = /^ */.exec(text)![0], body = text.slice(space.length);
  if (!BLOCK_START.test(body) || (space && !ITEM.test(text))) return text;
  const number = /^\d{1,9}(?=[.)]\s)/.exec(body)?.[0] ?? '';
  return `${space}${number}\\${body.slice(number.length)}`;
}
const guardItem = (text: string): string => (TASK.test(text) || FENCE.test(text) ? `\\${text}` : text);

/** Runs split at line breaks. */
const linesOf = (node: RichNode): RichRun[][] => runsOf(node).reduce<RichRun[][]>((out, run) => run.text.split('\n').reduce((acc, part, index) => {
  const piece = part ? [{ ...run, text: part }] : [];
  return index ? [...acc, piece] : [...acc.slice(0, -1), [...acc.at(-1)!, ...piece]];
}, out), [[]]);

function writeParagraph(node: RichNode): string {
  const tabs = '\t'.repeat(Math.min(MAX_INDENT, Math.max(0, Number(node.attrs?.indent) || 0)));
  // A line break inside a paragraph looks the same as a new one.
  return linesOf(node).map((runs) => tabs + serializeInlineRuns(runs, guardParagraph)).join('\n');
}

const indentLines = (text: string, width: number): string => text.split('\n').map((line) => (line ? ' '.repeat(width) + line : line)).join('\n');

function writeBlock(node: RichNode): string {
  const children = node.content ?? [];
  switch (node.type) {
    case 'heading': return `${'#'.repeat(Math.min(6, Math.max(1, Number(node.attrs?.level) || 1)))} ${oneLine(node)}`;
    case 'horizontalRule': return '---';
    case 'codeBlock': {
      const code = children.map((child) => child.text ?? '').join('');
      const language = typeof node.attrs?.language === 'string' ? node.attrs.language : '';
      const mark = language.includes('`') ? '~' : '`';
      const longest = Math.max(2, ...[...code.matchAll(/^\s*(`+|~+)/gm)].map((match) => match[1]!.length));
      const fence = mark.repeat(longest + 1);
      return `${fence}${language}\n${code}\n${fence}`;
    }
    case 'blockquote': return writeBlocks(children).split('\n').map((line) => (line ? `> ${line}` : '>')).join('\n');
    case 'bulletList': case 'orderedList': case 'taskList': {
      const start = Number(node.attrs?.start ?? 1);
      return children.map((item, index) => {
        const marker = node.type === 'orderedList' ? `${start + index}.` : '-';
        const [first, ...rest] = item.content ?? [];
        const box = node.type === 'taskList' ? `[${item.attrs?.checked ? 'x' : ' '}] ` : '';
        const [head = '', ...more] = (first ? linesOf(first) : []).map((runs, line) => serializeInlineRuns(runs, line ? guardParagraph : guardItem));
        const inside = [...more, ...(rest.length ? [writeBlocks(rest)] : [])].join('\n');
        return `${marker} ${box}${head}${inside ? `\n${indentLines(inside, marker.length + 1)}` : ''}`;
      }).join('\n');
    }
    default: return writeParagraph(node);
  }
}

function writeBlocks(blocks: readonly RichNode[]): string {
  return blocks.map((block, i) => {
    const previous = blocks[i - 1];
    const gap = !previous ? '' : previous.type === 'paragraph' && block.type === 'paragraph' ? '\n' : '\n\n';
    return gap + writeBlock(block);
  }).join('');
}

export const serializeRichText = (doc: RichNode): string => writeBlocks(doc.content ?? []);

/** The first line with any text, without its formatting: how a note is named in lists and briefs. */
export function firstLine(markdown: string): string {
  const visit = (nodes: readonly RichNode[]): string => {
    for (const node of nodes) {
      const text = node.type === 'codeBlock' ? (node.content?.[0]?.text ?? '').split('\n')[0]!
        : node.content?.some((child) => child.type === 'text') ? runsOf(node).map((run) => run.text).join('') : visit(node.content ?? []);
      if (text.trim()) return text.trim();
    }
    return '';
  };
  return visit(parseRichText(markdown).content ?? []);
}
