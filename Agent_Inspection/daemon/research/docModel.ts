import { smallestChange, type DocBlock, type DocChange, type DocParagraph, type DocRun, type DocStyle } from '../../shared/googleDoc.ts';
import { LibraryInputError } from '../library/types.ts';

/** Google's document format (Docs API v1): what Waystation shows of it, and how a change of words becomes requests. */

interface RawRun {
  readonly startIndex?: number;
  readonly endIndex?: number;
  readonly textRun?: { readonly content?: string; readonly suggestedInsertionIds?: readonly string[]; readonly suggestedDeletionIds?: readonly string[]; readonly textStyle?: { readonly bold?: boolean; readonly italic?: boolean; readonly underline?: boolean; readonly strikethrough?: boolean; readonly link?: { readonly url?: string } } };
  readonly inlineObjectElement?: { readonly inlineObjectId?: string };
  readonly person?: { readonly personProperties?: { readonly name?: string; readonly email?: string } };
  readonly richLink?: { readonly richLinkProperties?: { readonly title?: string; readonly uri?: string } };
}
interface RawParagraph { readonly elements?: readonly RawRun[]; readonly paragraphStyle?: { readonly namedStyleType?: string }; readonly bullet?: { readonly listId?: string; readonly nestingLevel?: number } }
interface RawElement {
  readonly startIndex?: number;
  readonly endIndex?: number;
  readonly paragraph?: RawParagraph;
  readonly table?: { readonly tableRows?: readonly { readonly tableCells?: readonly { readonly content?: readonly RawElement[] }[] }[] };
  readonly tableOfContents?: { readonly content?: readonly RawElement[] };
}
export interface RawDocument {
  readonly title?: string;
  /** Only given to someone who may edit the document. */
  readonly revisionId?: string;
  readonly body?: { readonly content?: readonly RawElement[] };
  readonly lists?: Readonly<Record<string, { readonly listProperties?: { readonly nestingLevels?: readonly { readonly glyphType?: string }[] } }>>;
  readonly inlineObjects?: Readonly<Record<string, { readonly inlineObjectProperties?: { readonly embeddedObject?: { readonly imageProperties?: { readonly contentUri?: string } } } }>>;
}
export type DocRequest = Readonly<Record<string, unknown>>;

const STYLES: Readonly<Record<string, DocStyle>> = { TITLE: 'title', SUBTITLE: 'subtitle', HEADING_1: 'h1', HEADING_2: 'h2', HEADING_3: 'h3', HEADING_4: 'h4', HEADING_5: 'h5', HEADING_6: 'h6' };
const COUNTED = /^(DECIMAL|ZERO_DECIMAL|UPPER_ALPHA|ALPHA|UPPER_ROMAN|ROMAN)$/;
/** Stands for anything that is not text. */
const OBJECT = '\uFFFC';
/** How much of the document is shown on each side of a change. */
const CONTEXT_CHARS = 90;
const fail = (message: string): never => { throw new LibraryInputError(message); };
const styleOf = (paragraph: RawParagraph): DocStyle => STYLES[paragraph.paragraphStyle?.namedStyleType ?? ''] ?? 'normal';
/** Same length as written, so places still match: a soft line break and a fixed space are typed like ordinary ones. */
const plain = (text: string): string => text.replace(/\u000B/g, '\n').replace(/\u00A0/g, ' ');

// ---- showing ----

/** Someone suggested it in Google Docs and nobody accepted it yet: not part of the document. */
const isSuggested = (element: RawRun): boolean => !!element.textRun?.suggestedInsertionIds?.length;
const isInSuggestion = (element: RawRun): boolean => isSuggested(element) || !!element.textRun?.suggestedDeletionIds?.length;

const safeLink = (url: string | undefined): { link?: string } => (url && /^(https?:|mailto:)/i.test(url) ? { link: url } : {});

function runOf(element: RawRun): DocRun | undefined {
  if (element.inlineObjectElement?.inlineObjectId) return { text: '', image: element.inlineObjectElement.inlineObjectId };
  const person = element.person?.personProperties;
  if (person) return { text: person.name ?? person.email ?? '' };
  const rich = element.richLink?.richLinkProperties;
  if (rich) return { text: rich.title ?? rich.uri ?? '', ...safeLink(rich.uri) };
  if (!element.textRun || isSuggested(element)) return undefined;
  const { content = '', textStyle: style = {} } = element.textRun;
  const text = plain(content.replace(/\n$/, ''));
  if (!text) return undefined;
  return { text, ...(style.bold ? { bold: true } : {}), ...(style.italic ? { italic: true } : {}), ...(style.underline && !style.link ? { underline: true } : {}), ...(style.strikethrough ? { strike: true } : {}), ...safeLink(style.link?.url) };
}

export function docBlocks(document: RawDocument): DocBlock[] {
  const counts = new Map<string, number[]>();
  const listOf = ({ bullet }: RawParagraph): DocParagraph['list'] => {
    if (!bullet?.listId) return undefined;
    const level = bullet.nestingLevel ?? 0;
    const glyph = document.lists?.[bullet.listId]?.listProperties?.nestingLevels?.[level]?.glyphType ?? '';
    // Deeper levels count from one again under each new item.
    const before = (counts.get(bullet.listId) ?? []).slice(0, level + 1);
    const number = (before[level] ?? 0) + 1;
    counts.set(bullet.listId, Object.assign([...before], { [level]: number }));
    return { level, marker: COUNTED.test(glyph) ? `${number}.` : '•' };
  };
  const walk = (content: readonly RawElement[] = [], isFixed = false): DocBlock[] => content.flatMap((element): DocBlock[] => {
    const start = element.startIndex ?? 0;
    if (element.tableOfContents) return walk(element.tableOfContents.content, true);
    if (element.table) return [{ kind: 'table', start, rows: (element.table.tableRows ?? []).map((row) => (row.tableCells ?? []).map((cell) => walk(cell.content, isFixed))) }];
    if (!element.paragraph) return [];
    const { elements = [] } = element.paragraph;
    const list = listOf(element.paragraph);
    const isText = !isFixed && elements.every((item) => item.textRun && !isInSuggestion(item));
    return [{ kind: 'paragraph', start, style: styleOf(element.paragraph), ...(list ? { list } : {}), runs: elements.flatMap((item) => runOf(item) ?? []),
      ...(isText ? { text: plain(elements.map((item) => item.textRun!.content ?? '').join('')).replace(/\n$/, '') } : {}) }];
  });
  return walk(document.body?.content);
}

/** Where Google keeps a picture of the document. Only its own picture servers are asked. */
export function pictureAddress(document: RawDocument, objectId: string): string | undefined {
  const objects = document.inlineObjects ?? {};
  const address = Object.hasOwn(objects, objectId) ? objects[objectId]?.inlineObjectProperties?.embeddedObject?.imageProperties?.contentUri : undefined;
  if (!address || !URL.canParse(address)) return undefined;
  const { protocol, hostname } = new URL(address);
  return protocol === 'https:' && /\.googleusercontent\.com$/.test(hostname) ? address : undefined;
}

// ---- changing ----

interface Place { readonly start: number; readonly end: number; readonly isHeading: boolean; readonly isList: boolean; /** Google's name for its style. */ readonly named: string }
/** The words of a document with the place of each character in it. */
export interface DocWords { readonly text: string; readonly places: readonly number[]; readonly paragraphs: readonly Place[]; readonly headings: readonly string[] }

export function docWords(document: RawDocument): DocWords {
  const parts: string[] = [];
  const places: number[] = [];
  const paragraphs: Place[] = [];
  const headings: string[] = [];
  const walk = (content: readonly RawElement[] = []): void => {
    for (const element of content) {
      for (const row of element.table?.tableRows ?? []) for (const cell of row.tableCells ?? []) walk(cell.content);
      if (!element.paragraph) continue;
      const style = styleOf(element.paragraph);
      const words = (element.paragraph.elements ?? []).map((item) => {
        const start = item.startIndex ?? 0;
        const text = item.textRun && !isSuggested(item) ? plain(item.textRun.content ?? '') : OBJECT.repeat(Math.max(0, (item.endIndex ?? start) - start));
        for (let i = 0; i < text.length; i += 1) places.push(start + i);
        return text;
      }).join('');
      parts.push(words);
      paragraphs.push({ start: element.startIndex ?? 0, end: element.endIndex ?? 0, isHeading: style !== 'normal', isList: !!element.paragraph.bullet, named: element.paragraph.paragraphStyle?.namedStyleType ?? 'NORMAL_TEXT' });
      if (style !== 'normal' && words.trim()) headings.push(words.trim());
    }
  };
  walk(document.body?.content);
  return { text: parts.join(''), places, paragraphs, headings };
}

/** One step at one place. Steps are carried out from the end of the document to its start, so none moves the next. */
interface Step { readonly start: number; readonly removed: number; readonly requests: readonly DocRequest[] }
/** A line of the words to find: where it is in the text. Lines end where paragraphs do, or at a soft line break. */
interface OldLine { readonly text: string; readonly at: number }

const CROSSING = 'A change cannot reach across table cells, pictures or other objects. Change the text around them separately.';
const shorten = (text: string): string => (text.length > 60 ? `${text.slice(0, 60)}…` : text);
const startOf = (words: DocWords, { at }: OldLine): number => words.places[at] ?? fail('That place in the document cannot be changed.');
const endOf = (words: DocWords, line: OldLine): number => (line.text ? words.places[line.at + line.text.length - 1]! + 1 : startOf(words, line));
const paragraphAt = (words: DocWords, place: number): Place => words.paragraphs.find((item) => place >= item.start && place < item.end) ?? fail('That place in the document cannot be changed.');
const isWhole = (words: DocWords, line: OldLine): boolean => { const start = startOf(words, line); const paragraph = paragraphAt(words, start); return start === paragraph.start && endOf(words, line) === paragraph.end - 1; };

const MARKER = /^(?:(#{1,3})|-)[ \t]+/;
interface NewLine { readonly text: string; readonly heading?: number; readonly isBullet: boolean }
function newLine(text: string): NewLine {
  const marker = MARKER.exec(text);
  return { text: marker ? text.slice(marker[0].length) : text, isBullet: !!marker && !marker[1], ...(marker?.[1] ? { heading: marker[1].length } : {}) };
}

/** Gives paragraphs the look their markers ask for. They start out like `paragraph`, which they were split from. */
function styleRequests(lines: readonly NewLine[], from: number, paragraph: Place, mayStayInList: boolean): DocRequest[] {
  const requests: DocRequest[] = [];
  const isInList = paragraph.isList && mayStayInList && lines.every((line) => !line.heading && !line.isBullet);
  let bullets: { startIndex: number; endIndex: number } | undefined;
  const endBullets = () => { if (bullets) requests.push({ createParagraphBullets: { range: bullets, bulletPreset: 'BULLET_DISC_CIRCLE_SQUARE' } }); bullets = undefined; };
  let at = from;
  for (const line of lines) {
    const range = { startIndex: at, endIndex: at + line.text.length + 1 };
    at = range.endIndex;
    if (line.heading || paragraph.isHeading) requests.push({ updateParagraphStyle: { range, paragraphStyle: { namedStyleType: line.heading ? `HEADING_${line.heading}` : 'NORMAL_TEXT' }, fields: 'namedStyleType' } });
    if (paragraph.isList && !isInList && !line.isBullet) requests.push({ deleteParagraphBullets: { range } });
    if (!line.isBullet || paragraph.isList) { endBullets(); continue; }
    bullets = { startIndex: bullets?.startIndex ?? range.startIndex, endIndex: range.endIndex };
  }
  endBullets();
  return requests;
}

/** New lines behind or before a place. Only at the edge of a paragraph do they become paragraphs of their own, with markers. */
function insertLines(words: DocWords, place: number, raw: readonly string[], isBehind: boolean, mayStayInList = true): Step {
  const paragraph = paragraphAt(words, place);
  const isOwn = isBehind ? place === paragraph.end - 1 : place === paragraph.start;
  const lines = raw.map((text) => (isOwn ? newLine(text) : { text, isBullet: false }));
  const text = lines.map((line) => line.text).join('\n');
  return { start: place, removed: 0, requests: [{ insertText: { location: { index: place }, text: isBehind ? `\n${text}` : `${text}\n` } },
    ...(isOwn ? styleRequests(lines, isBehind ? place + 1 : place, paragraph, mayStayInList) : [])] };
}

/** Whether the characters `from` to `to` (not included) of the text stand side by side in the document. */
const isJoined = ({ places }: DocWords, from: number, to: number): boolean => from >= 0 && to <= places.length && places[to - 1]! - places[from]! === to - 1 - from;

/** Other words in the same line. */
function rewrite(words: DocWords, old: OldLine, raw: string): Step[] {
  const isMarked = isWhole(words, old) && MARKER.test(raw);
  const line = isMarked ? newLine(raw) : { text: raw, isBullet: false };
  const { from, removed, added } = smallestChange(old.text, line.text);
  const first = old.at + from;
  if (removed.includes(OBJECT) || (removed && !isJoined(words, first, first + removed.length))) fail(CROSSING);
  const start = from ? words.places[first - 1]! + 1 : startOf(words, old);
  const end = start + removed.length;
  const paragraph = paragraphAt(words, start);
  // Written behind the old words before those go, so that it takes over their formatting.
  const requests = [
    ...(added ? [{ insertText: { location: { index: end }, text: added } }] : []),
    ...(removed ? [{ deleteContentRange: { range: { startIndex: start, endIndex: end } } }] : []),
    ...(isMarked ? styleRequests([line], paragraph.start, paragraph, true) : []),
  ];
  return requests.length ? [{ start, removed: removed.length, requests }] : [];
}

/** Takes lines out, with one line break. Google never gives up the last one of a cell, or the one before a table. */
function removeLines(words: DocWords, lines: readonly OldLine[], isBehindOthers: boolean): Step {
  const from = lines[0]!.at;
  const to = lines.at(-1)!.at + lines.at(-1)!.text.length;
  const cut = (first: number, last: number, after: readonly DocRequest[] = []): Step => {
    if (words.text.slice(first, last).includes(OBJECT) || !isJoined(words, first, last)) fail(CROSSING);
    const range = { startIndex: words.places[first]!, endIndex: words.places[last - 1]! + 1 };
    return { start: range.startIndex, removed: range.endIndex - range.startIndex, requests: [{ deleteContentRange: { range } }, ...after] };
  };
  // The line break towards the words before has to be a real one, and not the edge of a table cell.
  if (isBehindOthers && !isJoined(words, from - 1, from + 1)) fail(CROSSING);
  const isWholeLines = isWhole(words, lines[0]!) && isWhole(words, lines.at(-1)!);
  if ((isWholeLines || !isBehindOthers) && isJoined(words, from, to + 2)) return cut(from, to + 1);
  if ((isWholeLines || isBehindOthers) && from > 0 && isJoined(words, from - 1, Math.max(to, from + 1))) {
    const before = paragraphAt(words, words.places[from - 1]!);
    // The two paragraphs become one, which should look like the one that stays.
    return cut(from - 1, to, isWholeLines ? [{ updateParagraphStyle: { range: { startIndex: before.start, endIndex: before.end }, paragraphStyle: { namedStyleType: before.named }, fields: 'namedStyleType' } }] : []);
  }
  return to > from ? cut(from, to) : fail('That line cannot be removed: Google keeps at least one there.');
}

/** What to do for one change. Whole lines that stay are left alone, so new lines are never mixed up with them. */
function stepsFor(words: DocWords, at: number, find: string, replace: string): Step[] {
  let next = at;
  const old = find.split('\n').map((text): OldLine => { const line = { text, at: next }; next += text.length + 1; return line; });
  const wanted = replace.split('\n');
  const most = Math.min(old.length, wanted.length);
  let head = 0;
  while (head < most && old[head]!.text === wanted[head]) head += 1;
  let tail = 0;
  while (tail < most - head && old.at(-1 - tail)!.text === wanted.at(-1 - tail)) tail += 1;
  const from = old.slice(head, old.length - tail);
  const to = wanted.slice(head, wanted.length - tail);
  const pairs = Math.min(from.length, to.length);
  const steps = from.slice(0, pairs).flatMap((line, i) => rewrite(words, line, to[i]!));
  if (from.length > pairs) return [...steps, removeLines(words, from.slice(pairs), head + pairs > 0)];
  if (to.length === pairs) return steps;
  const before = from[pairs - 1] ?? old[head - 1];
  return [...steps, before ? insertLines(words, endOf(words, before), to.slice(pairs), true) : insertLines(words, startOf(words, old[head]!), to.slice(pairs), false)];
}

function atEnd(words: DocWords, text: string): Step[] {
  const last = words.paragraphs.at(-1) ?? fail('That document has no place for text.');
  const lines = text.split('\n');
  if (last.end - last.start > 1) return [insertLines(words, last.end - 1, lines, true, false)];
  const [first, ...rest] = lines;
  return [...rewrite(words, { text: '', at: words.text.length - 1 }, first!), ...(rest.length ? [insertLines(words, last.end - 1, rest, true, false)] : [])];
}

function locate(words: DocWords, { find, replace }: DocChange): Step[] {
  if (!find) return atEnd(words, replace);
  const at = words.text.indexOf(find);
  if (at < 0) return fail(`These words are not in the document: "${shorten(find)}". Read it again and copy them exactly.`);
  if (words.text.indexOf(find, at + 1) >= 0) return fail(`These words are in the document more than once: "${shorten(find)}". Include more of the text around them.`);
  return stepsFor(words, at, find, replace);
}

function requestsOf(changes: readonly (readonly Step[])[]): DocRequest[] {
  // At the same place the later lines go in first: the earlier ones then push them along.
  const ordered = changes.flatMap((steps, change) => steps.map((step, order) => ({ ...step, change, order }))).sort((a, b) => b.start - a.start || b.order - a.order);
  ordered.forEach((item, i) => {
    const next = ordered[i + 1];
    if (next && next.change !== item.change && (next.start === item.start || next.start + next.removed > item.start)) fail('Two of the changes touch the same words. Make them one change.');
  });
  return ordered.flatMap((item) => item.requests);
}

/** Each change with the words around it in the document itself, for the operator to judge it by. */
export function withContext({ text }: DocWords, changes: readonly DocChange[]): DocChange[] {
  return changes.map(({ find, replace }) => {
    const at = find ? text.indexOf(find) : text.length;
    const end = at + find.length;
    return { find, replace, before: text.slice(Math.max(0, at - CONTEXT_CHARS), at), after: text.slice(end, end + CONTEXT_CHARS) };
  });
}

/** The operator judged these changes by the words around them, so those must still be there. */
export function assertSameContext({ text }: DocWords, changes: readonly DocChange[]): void {
  for (const { find, before = '', after = '' } of changes) {
    if (find && text.includes(find) && !text.includes(before + find + after)) fail('The text around this change was edited in the meantime. Ask for the change again.');
  }
}

export const changeRequests = (words: DocWords, changes: readonly DocChange[]): DocRequest[] => requestsOf(changes.map((change) => locate(words, change)));

/** For one paragraph the operator typed over. It must still say what they saw. */
export function paragraphRequests(words: DocWords, start: number, before: string, after: string): DocRequest[] {
  const paragraph = words.paragraphs.find((item) => item.start === start);
  const at = words.places.indexOf(start);
  if (!paragraph || at < 0 || words.text.slice(at, at + paragraph.end - paragraph.start).replace(/\n$/, '') !== before) return fail('This paragraph was changed in Google Docs in the meantime. Refresh the document and try again.');
  return requestsOf([stepsFor(words, at, before, after)]);
}
