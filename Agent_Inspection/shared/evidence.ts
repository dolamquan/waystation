import { splitPages } from './research.ts';

/**
 * What a citation rests on. In replies the agent adds the words it relied on, `[S1 p.4 "exact words"]`; they are looked
 * up in the source, so a quote is only shown as evidence when it is really there. Without one, the passage that shares
 * the most words with the claim is found, and presented as no more than that.
 */

/**
 * A citation with a quote; code is matched first, to be skipped. The quote never runs into another citation, so one the
 * agent forgot to close cannot swallow the next, and a few words after it ("(Table 2)") are let go.
 */
const QUOTED = /(```[\s\S]*?```|`[^`\n]*`)|\[([SW]\d{1,4}(?:,?\s+pp?\.?\s*\d{1,4}(?:\s*[-–]\s*\d{1,4})?)?)\s*[,:;–—-]?\s*["“]((?:(?!["”][^[\]"“”\n]{0,80}\])(?!\[[SW]\d)[^\n]){1,600})["”][^[\]"“”\n]{0,80}\]/g;
/** `[S1 p.2 "a"; S2 p.3 "b"]`: two citations in one bracket. */
const JOINED = /(```[\s\S]*?```|`[^`\n]*`)|(["”])\s*[;,]\s*(?=[SW]\d{1,4}(?:,?\s+pp?\.?\s*\d{1,4}(?:\s*[-–]\s*\d{1,4})?)?\s*[,:]?\s*["“])/g;
/** Stands for quote N inside a citation. Private-use characters, which ordinary text does not contain. */
export const EVIDENCE_MARK = /\uE002\d+\uE003/g;

/** Takes the quotes out of citations before formatting is read, leaving a marker that `splitCitations` understands. */
export function takeQuotes(source: string): { readonly text: string; readonly quotes: readonly string[] } {
  const quotes: string[] = [];
  const text = source.replace(/[\uE002\uE003]/g, '').replace(JOINED, (whole, code?: string, close?: string) => (code ? whole : `${close}] [`)).replace(QUOTED, (whole, code: string | undefined, citation: string, quote: string) => {
    if (code) return whole;
    quotes.push(quote.trim());
    return `[${citation}\uE002${quotes.length - 1}\uE003]`;
  });
  return { text, quotes };
}

export interface Evidence {
  /** `quote`: the agent's words are in the source. `closest`: the most similar passage. `none`: nothing similar enough. */
  readonly kind: 'quote' | 'closest' | 'none';
  /** Where it was found, which for a quote can be another page than the one cited. */
  readonly page?: number;
  readonly before: string;
  readonly match: string;
  readonly after: string;
}
export interface EvidenceQuery { readonly page?: number; readonly quote?: string; readonly claim: string }

type Page = ReturnType<typeof splitPages>[number];
type Span = { readonly start: number; readonly end: number };

const NOTHING: Evidence = { kind: 'none', before: '', match: '', after: '' };
const CONTEXT_CHARS = 180;
/** A quote with fewer letters than this is only looked for on the cited page. */
const SHORT_QUOTE = 12;
/** Room for what an ellipsis in a quote left out. */
const MAX_GAP = 600;
const MAX_PIECES = 8;
const LONG_PASSAGE = 500;
const MIN_COVERAGE = 0.2;
const MIN_SHARED_WORDS = 2;
const LETTER = /[\p{L}\p{N}]/u;
const DIGIT = /\p{N}/u;
const COMPARISON = /[<>=≤≥≠±%]/;
const SENTENCE_END = /[.!?]["”’)\]]*\s+(?=[\p{Lu}"“(])|\n\s*\n/gu;
/** Words too common to say what a text is about. */
export const STOP_WORDS: ReadonlySet<string> = new Set('a about all also an and any are as at be been both but by can could did do does each for from had has have how in into is it its may more most no not of on only or our over same should so some such than that the their them then there these they this those through to under up used using was we were what when where which while who will with would you your'.split(' '));

interface Key { readonly key: string; readonly starts: readonly number[]; readonly ends: readonly number[] }

/**
 * The parts of a text that carry its meaning, in lower case, with the place each came from. Line breaks, ligatures,
 * accents and quote marks differ between a page and a quote of it, so they are dropped. Decimal points, minus signs and
 * comparisons are kept: without them "1.5%" would pass for "15%".
 */
function keyOf(text: string): Key {
  const starts: number[] = [];
  const ends: number[] = [];
  let key = '';
  let index = 0;
  const add = (part: string, end: number) => { key += part; for (let i = 0; i < part.length; i += 1) { starts.push(index); ends.push(end); } };
  for (const char of text) {
    const end = index + char.length;
    const [previous = ' ', next = ' '] = [text[index - 1], text[end]];
    if (COMPARISON.test(char)) add(char, end);
    else if (/[.,]/.test(char)) { if (DIGIT.test(previous) && DIGIT.test(next)) add(char, end); }
    else if (/[-−–]/.test(char)) { if (DIGIT.test(next) && /[\s(=<>≤≥≠±[]/.test(previous)) add('-', end); }
    else if (/\p{M}/u.test(char)) { if (ends.at(-1) === index) ends[ends.length - 1] = end; }
    else for (const letter of char.normalize('NFKD').toLowerCase()) if (LETTER.test(letter)) add(letter, end);
    index = end;
  }
  return { key, starts, ends };
}

/** Where `piece` stands as whole words in `text`, from `from` and before `limit`. */
function findPiece({ key, starts, ends }: Key, piece: string, from: number, limit = key.length): number {
  const area = key.slice(from, limit);
  for (let found = area.indexOf(piece); found >= 0; found = area.indexOf(piece, found + 1)) {
    const first = from + found;
    const next = first + piece.length;
    const joinsBefore = first > 0 && ends[first - 1] === starts[first] && /[\p{L}\p{N}.,-]/u.test(key[first - 1]!) && /[\p{L}\p{N}]/u.test(piece[0]!);
    // A digit straight after a word is a footnote mark, not part of it.
    const joinsAfter = next < key.length && ends[next - 1] === starts[next] && (DIGIT.test(piece.at(-1)!) ? /[\p{L}\p{N}.,]/u : /\p{L}/u).test(key[next]!) && LETTER.test(piece.at(-1)!);
    if (!joinsBefore && !joinsAfter) return first;
  }
  return -1;
}

function findQuote(text: string, quote: string): Span | undefined {
  const pieces = quote.split(/\s*(?:\[?(?:\.\.\.|…)\]?)\s*/).map((piece) => keyOf(piece).key).filter(Boolean);
  if (!pieces.length || pieces.length > MAX_PIECES) return undefined;
  const whole = keyOf(text);
  // Pieces after the first are only looked for nearby, which also keeps this fast in a long source.
  for (let first = findPiece(whole, pieces[0]!, 0); first >= 0;) {
    let next = first + pieces[0]!.length;
    const complete = pieces.slice(1).every((piece) => {
      const found = findPiece(whole, piece, next, next + MAX_GAP + piece.length);
      next = found + piece.length;
      return found >= 0;
    });
    if (complete) return { start: whole.starts[first]!, end: whole.ends[next - 1]! };
    if (pieces.length === 1) return undefined;
    first = findPiece(whole, pieces[0]!, first + 1);
  }
  return undefined;
}

const wordsOf = (text: string): string[] => (text.normalize('NFKC').toLowerCase().match(/\p{N}+(?:[.,]\p{N}+)*|\p{L}+/gu) ?? [])
  .filter((word) => !STOP_WORDS.has(word) && (word.length > 1 || /\p{N}/u.test(word)))
  .map((word) => (word.length > 4 ? word.replace(/(?:ing|ed|es|s)$/, '') : word));

/** Sentences, with very long runs (tables, reference lists) cut up. */
function passagesOf(text: string): Span[] {
  const edges = [0, ...[...text.matchAll(SENTENCE_END)].map((match) => match.index + match[0].length), text.length];
  const spans: Span[] = [];
  for (let i = 1; i < edges.length; i += 1) {
    let start = edges[i - 1]!;
    while (edges[i]! - start > LONG_PASSAGE) {
      const space = text.slice(start, start + LONG_PASSAGE).search(/\s\S*$/);
      const cut = start + (space > 0 ? space + 1 : LONG_PASSAGE);
      spans.push({ start, end: cut });
      start = cut;
    }
    if (text.slice(start, edges[i]).trim()) spans.push({ start, end: edges[i]! });
  }
  return spans;
}

/** The sentence, or two in a row, that shares the most with the claim. Rare words and numbers count for more. */
function closestPassage(pages: readonly Page[], claim: string): { page: Page; span: Span } | undefined {
  const wanted = [...new Set(wordsOf(claim))];
  const passages = pages.flatMap((page) => passagesOf(page.text).map((span) => ({ page, span, words: new Set(wordsOf(page.text.slice(span.start, span.end))) })));
  const weight = new Map(wanted.map((word) => {
    const count = passages.reduce((sum, passage) => sum + (passage.words.has(word) ? 1 : 0), 0);
    return [word, Math.log(1 + (passages.length + 1) / (count + 1)) * (/\p{N}/u.test(word) ? 2 : 1)] as const;
  }));
  const total = [...weight.values()].reduce((sum, value) => sum + value, 0);
  let best: { page: Page; span: Span; score: number } | undefined;
  const consider = (page: Page, span: Span, has: (word: string) => boolean, cost: number) => {
    const shared = wanted.filter(has);
    const score = shared.reduce((sum, word) => sum + weight.get(word)!, 0) / total - cost;
    if (shared.length >= MIN_SHARED_WORDS && score >= MIN_COVERAGE && score > (best?.score ?? 0)) best = { page, span, score };
  };
  passages.forEach(({ page, span, words }, index) => {
    consider(page, span, (word) => words.has(word), 0);
    const next = passages[index + 1];
    if (next?.page === page) consider(page, { start: span.start, end: next.span.end }, (word) => words.has(word) || next.words.has(word), 0.1);
  });
  return best;
}

const flat = (text: string): string => text.replace(/\s+/g, ' ');

function evidenceAt(kind: 'quote' | 'closest', page: Page, { start, end }: Span): Evidence {
  const before = page.text.slice(Math.max(0, start - CONTEXT_CHARS), start);
  const after = page.text.slice(end, end + CONTEXT_CHARS);
  return {
    kind, ...(page.page ? { page: page.page } : {}), match: flat(page.text.slice(start, end)).trim(),
    // Cut at a word, unless the page starts or ends there.
    before: flat(start > CONTEXT_CHARS ? before.replace(/^\S*\s/, '… ') : before).trimStart(),
    after: flat(end + CONTEXT_CHARS < page.text.length ? after.replace(/\s\S*$/, ' …') : after).trimEnd(),
  };
}

/** Finds what a citation points to in the source's text. */
export function findEvidence(source: string, { page: wanted, quote, claim }: EvidenceQuery): Evidence {
  const pages = splitPages(source);
  // Web pages and pasted text have no page numbers, whatever the citation says.
  const page = pages.some((item) => item.page !== undefined) ? wanted : undefined;
  const cited = page === undefined ? pages : pages.filter((item) => item.page === page);
  if (quote) {
    const isShort = keyOf(quote).key.length < SHORT_QUOTE;
    const distance = (item: Page) => Math.abs((item.page ?? 0) - (page ?? 0));
    for (const item of isShort || page === undefined ? cited : pages.toSorted((a, b) => distance(a) - distance(b))) {
      const span = findQuote(item.text, quote);
      if (span) return evidenceAt('quote', item, span);
    }
  }
  const closest = closestPassage(cited, claim || quote || '');
  return closest ? evidenceAt('closest', closest.page, closest.span) : NOTHING;
}

/** Stands for a citation in the text given to `claimAround`. */
export const CITATION_SPOT = '\uE004';

/** The claim a citation belongs to: the words since the citation before it, or the whole sentence when those are too few. */
export function claimAround(before: string, after: string): string {
  const clean = (text: string) => flat(text.replaceAll(CITATION_SPOT, ' ')).trim();
  const lead = before.replace(/[\s\uE004,;]+$/, '');
  const sentence = lead.split(SENTENCE_END).at(-1) ?? '';
  const tail = clean(sentence.split(CITATION_SPOT).at(-1) ?? '');
  if (wordsOf(tail).length >= 3) return tail;
  return clean(sentence) || clean(after.split(SENTENCE_END)[0] ?? '');
}
