import { closesFence, FENCE } from './richText.ts';

/** What research replies and notes add to formatted text: tables, equations, visuals and pictures. */

export type ResearchBlock =
  | { readonly kind: 'text'; readonly text: string; readonly math: readonly MathPart[] }
  | { readonly kind: 'math'; readonly tex: string }
  | { readonly kind: 'visual'; readonly id: string; readonly caption: string }
  /** A picture kept in the project. */
  | { readonly kind: 'image'; readonly id: string; readonly caption: string }
  /** A page of a PDF source, drawn as it looks. */
  | { readonly kind: 'figure'; readonly source: string; readonly page: number; readonly caption: string }
  /** A Google document among the sources, as it is now. */
  | { readonly kind: 'document'; readonly source: string }
  | { readonly kind: 'table'; readonly head: readonly Cell[]; readonly rows: readonly (readonly Cell[])[] };
export interface MathPart { readonly tex: string; readonly display: boolean }
/** Text whose equations are replaced by `MATH_MARK` markers, so their backslashes and stars are not read as formatting. */
export interface Cell { readonly text: string; readonly math: readonly MathPart[] }

const VISUAL = /^\s*!\[((?:[^[\]]|\[[^[\]]*\])*)\]\(visuals\/([a-z0-9][\w-]{0,80})\.html\)\s*$/i;
const IMAGE = /^\s*!\[((?:[^[\]]|\[[^[\]]*\])*)\]\(images\/(I\d{1,5})\.(?:png|jpe?g|gif|webp)\)\s*$/i;
const FIGURE = /^\s*!\[((?:[^[\]]|\[[^[\]]*\])*)\]\(sources\/([SW]\d{1,4})\.pdf#page=(\d{1,4})\)\s*$/i;
const DOCUMENT = /^\s*!\[((?:[^[\]]|\[[^[\]]*\])*)\]\(google\/(S\d{1,4})\)\s*$/i;
const DIVIDER = /^\s*\|?(?:\s*:?-+:?\s*\|)+(?:\s*:?-+:?\s*)?$/;
/** Larger tables stay as text: every row is filled to the header's width, so a small reply could ask for a million cells. */
const MAX_COLUMNS = 24;
const MAX_CELLS = 3000;
/** Code spans and links first, so a `$` inside them is left alone. */
const DOLLAR_MATH = /(`[^`\n]*`|\]\([^()\n]*\))|(?<!\\)\$\$([^$\n]+)\$\$|(?<!\\)\$(?!\s)([^$\n]*[^$\s\\])\$(?!\d)/g;
const MATH = new RegExp(DOLLAR_MATH.source + /|\\\(((?:(?!\\\)).)+)\\\)/.source, 'g');
/** Marks where equation N goes. Private-use characters, which ordinary text does not contain. */
export const MATH_MARK = /\uE000(\d+)\uE001/g;

/** A fence behind list and quote marks or an indent. */
const INNER_FENCE = /^((?:\s*(?:>|[-*+]|\d{1,9}[.)]))*)(\s*)(`{3,}(?=[^`]*$)|~{3,}(?=[^~]*$))/;
const ITEM = /^\s*([-*+]|\d{1,9}[.)])\s/;
const indentOf = (line: string): number => /^\s*/.exec(line)![0].replaceAll('\t', '    ').length;

/** Whether line `at`, which is indented, belongs to a list item above it. */
function isInItem(lines: readonly string[], at: number): boolean {
  const indent = indentOf(lines[at]!);
  for (let i = at - 1; i >= 0; i -= 1) if (lines[i]!.trim() && indentOf(lines[i]!) < indent) return ITEM.test(lines[i]!);
  return false;
}

/** Where the code block that opens on line `at` ends (the line after it), and whether it is inside a quote or a list. */
function fencedCode(lines: readonly string[], at: number): { readonly end: number; readonly isInside: boolean } | undefined {
  const open = INNER_FENCE.exec(lines[at]!);
  if (!open) return undefined;
  if (FENCE.test(lines[at]!) && (!open[2] || !isInItem(lines, at))) {
    const close = lines.findIndex((line, i) => i > at && closesFence(line, open[3]!));
    return { end: close < 0 ? lines.length : close + 1, isInside: false };
  }
  const isQuote = open[1]!.includes('>');
  for (let end = at + 1; end < lines.length; end += 1) {
    const line = lines[end]!;
    // The quote or the list item is over, and its code with it.
    if (isQuote ? !/^\s*>/.test(line) : line.trim() && !/^\s/.test(line)) return { end, isInside: true };
    if (closesFence(line.replace(/^[\s>]+/, ''), open[3]!)) return { end: end + 1, isInside: true };
  }
  return { end: lines.length, isInside: true };
}

/** Changes text but not the code blocks in it. */
function outsideCode(text: string, change: (part: string) => string): string {
  if (!/`{3}|~{3}/.test(text)) return change(text);
  const lines = text.split('\n');
  const out: string[] = [];
  let from = 0;
  for (let i = 0; i < lines.length;) {
    const end = fencedCode(lines, i)?.end;
    if (!end) { i += 1; continue; }
    if (i > from) out.push(change(lines.slice(from, i).join('\n')));
    out.push(...lines.slice(i, end));
    i = end; from = end;
  }
  if (from < lines.length) out.push(change(lines.slice(from).join('\n')));
  return out.join('\n');
}

/** Takes the inline equations out of a piece of text. */
export function takeMath(source: string): Cell {
  const math: MathPart[] = [];
  // Without a closing delimiter each opening parenthesis would retry the entire remaining line.
  const pattern = source.includes('\\)') ? MATH : DOLLAR_MATH;
  const text = outsideCode(source.replace(/[\uE000\uE001]/g, ''), (part) => part.replace(pattern, (whole, skip: string | undefined, display?: string, inline?: string, parens?: string) => {
    if (skip) return whole;
    math.push({ tex: (display ?? inline ?? parens ?? '').trim(), display: display !== undefined });
    return `\uE000${math.length - 1}\uE001`;
  }));
  return { text, math };
}

/** Cells of a table row. `\|` is a literal bar. */
const rawCells = (line: string): string[] => line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, '|'));
const cellsOf = (line: string): Cell[] => rawCells(line).map(takeMath);

/** What stands between `$$ … $$` or `\\[ … \\]`. */
const texOf = (source: string): string => source.trim().slice(2, -2).trim();

/** A stretch of a document as it was written. Everything but `text` is drawn in its own way and is never rewritten. */
export interface ResearchSegment { readonly kind: 'text' | 'code' | 'visual' | 'image' | 'document' | 'math' | 'table'; readonly source: string }

/** Splits a document into formatted text and the parts drawn in their own way. Code blocks are left whole. */
export function researchSegments(source: string): ResearchSegment[] {
  const lines = source.split(/\r?\n/);
  const segments: ResearchSegment[] = [];
  let plain: string[] = [];
  const flush = () => { if (plain.some((line) => line.trim())) segments.push({ kind: 'text', source: plain.join('\n').replace(/^\n+|\n+$/g, '') }); plain = []; };
  const add = (kind: ResearchSegment['kind'], end: number) => { flush(); segments.push({ kind, source: lines.slice(i, end).join('\n') }); i = end; };
  const exhausted = new Set<string>();
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const code = fencedCode(lines, i);
    // Code in a quote or a list stays with it; other code is kept apart, so a `$` in it is never taken for an equation.
    if (code?.isInside) { plain.push(...lines.slice(i, code.end)); i = code.end; continue; }
    if (code) { add('code', code.end); continue; }
    if (VISUAL.test(line)) { add('visual', i + 1); continue; }
    if (IMAGE.test(line) || FIGURE.test(line)) { add('image', i + 1); continue; }
    if (DOCUMENT.test(line)) { add('document', i + 1); continue; }
    const opener = /^\s*(\$\$|\\\[)/.exec(line)?.[1];
    if (opener) {
      const closer = opener === '$$' ? '$$' : '\\]';
      const first = line.trim().slice(2);
      let end = first.endsWith(closer) ? i : -1;
      // Scan only the remaining lines, once per block or unmatched delimiter.
      if (end < 0 && !first.includes(closer) && !exhausted.has(closer)) {
        for (let at = i + 1; at < lines.length; at += 1) {
          if (lines[at]!.trimEnd().endsWith(closer)) { end = at; break; }
        }
        if (end < 0) exhausted.add(closer);
      }
      if (end >= 0 && texOf(lines.slice(i, end + 1).join('\n'))) { add('math', end + 1); continue; }
    }
    if (line.includes('|') && DIVIDER.test(lines[i + 1] ?? '')) {
      let end = i + 2;
      while (end < lines.length && lines[end]!.includes('|')) end += 1;
      const columns = cellsOf(line).length;
      if (columns <= MAX_COLUMNS && columns * (end - i) <= MAX_CELLS) { add('table', end); continue; }
      plain.push(...lines.slice(i, end));
      i = end; continue;
    }
    plain.push(line); i += 1;
  }
  flush();
  return segments;
}

/** A document ready to draw. */
export const researchBlocks = (source: string): ResearchBlock[] => researchSegments(source).map(({ kind, source: raw }): ResearchBlock => {
  if (kind === 'visual') { const [, caption, id] = VISUAL.exec(raw)!; return { kind, caption: caption!.trim(), id: id! }; }
  if (kind === 'image') {
    const image = IMAGE.exec(raw);
    if (image) return { kind, caption: image[1]!.trim(), id: image[2]!.toUpperCase() };
    const [, caption, source, page] = FIGURE.exec(raw)!;
    return { kind: 'figure', caption: caption!.trim(), source: source!.toUpperCase(), page: Number(page) };
  }
  if (kind === 'document') return { kind, source: DOCUMENT.exec(raw)![2]!.toUpperCase() };
  if (kind === 'math') return { kind, tex: texOf(raw) };
  if (kind === 'table') {
    const [head, , ...rows] = raw.split('\n').map(cellsOf);
    return { kind, head: head!, rows: rows.map((cells) => head!.map((_, column) => cells[column] ?? { text: '', math: [] })) };
  }
  return kind === 'code' ? { kind: 'text', text: raw, math: [] } : { kind: 'text', ...takeMath(raw) };
});

/** A table's cells as they were written, and a table written from its cells. */
export const tableCells = (source: string): string[][] => {
  const [head, , ...rows] = source.split(/\r?\n/).map(rawCells);
  // As wide as the widest row, so a cell too many (often an unescaped `|`) is shown and not dropped.
  const width = [head!, ...rows].reduce((most, cells) => Math.max(most, cells.length), 0);
  return [head!, ...rows].map((cells) => Array.from({ length: width }, (_, column) => cells[column] ?? ''));
};
/** The row under the headings, which says how each column is aligned. */
export const tableAlignment = (source: string): string[] => rawCells(source.split(/\r?\n/)[1] ?? '');
export function writeTable(rows: readonly (readonly string[])[], align: readonly string[] = []): string {
  const row = (cells: readonly string[]): string => `| ${cells.map((cell) => cell.replace(/\s*\n\s*/g, ' ').trim().replace(/(?<!\\)\|/g, '\\|')).join(' | ')} |`;
  const [head = [''], ...body] = rows;
  return [row(head), row(head.map((_, column) => align[column] || '---')), ...body.map(row)].join('\n');
}
