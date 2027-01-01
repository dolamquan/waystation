import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { PDFPageProxy } from 'pdfjs-dist';
import type { TextContent } from 'pdfjs-dist/types/src/display/api.js';
import { LibraryInputError } from '../library/types.ts';

/** PDF.js wants folder addresses that end in a forward slash, on Windows too. */
const PDFJS_ROOT = `${dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')).replaceAll('\\', '/')}/`;

/** Turns a downloaded or uploaded source into the plain text agents read and citations point into. */

const MAX_PDF_PAGES = 500;
export const MAX_SOURCE_CHARS = 2_000_000;
/** Markup read from one page; far more than any article needs. */
const MAX_HTML_CHARS = 8_000_000;
const PDF_DEADLINE_MS = 60_000;

export interface ExtractedText {
  readonly text: string;
  readonly chars: number;
  readonly title?: string;
  readonly pages?: number;
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (whole, name: string) => {
    if (!name.startsWith('#')) return ENTITIES[name.toLowerCase()] ?? whole;
    const code = /^#x/i.test(name) ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

const tidy = (text: string): string => text.replace(/\r\n?/g, '\n').replace(/[ \t\u00a0]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
/** Elements whose whole content is dropped. */
const DROPPED: ReadonlySet<string> = new Set(['script', 'style', 'noscript', 'svg', 'template', 'head', 'title', 'nav', 'footer', 'form']);
const BLOCKS: ReadonlySet<string> = new Set(['p', 'div', 'section', 'tr', 'ul', 'ol', 'table', 'blockquote', 'pre', 'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

/** What a tag becomes in the text. */
function tagText(name: string, closing: boolean): string {
  if (closing) return BLOCKS.has(name) ? '\n\n' : name === 'td' || name === 'th' ? ' | ' : ' ';
  if (/^h[1-6]$/.test(name)) return `\n\n${'#'.repeat(Number(name[1]))} `;
  return name === 'li' ? '\n- ' : name === 'br' ? '\n' : ' ';
}

function titleOf(html: string, lower: string): string | undefined {
  const tag = lower.indexOf('<title');
  const start = tag < 0 ? -1 : html.indexOf('>', tag);
  const end = start < 0 ? -1 : html.indexOf('<', start);
  return end < 0 ? undefined : decodeEntities(html.slice(start + 1, end)).replace(/\s+/g, ' ').trim() || undefined;
}

/**
 * Readable text of a web page, with headings and lists kept as Markdown. One forward pass: pages come from
 * anywhere, and tag-matching patterns take minutes on a page of unclosed tags.
 */
export function htmlToText(page: string): ExtractedText {
  const html = page.slice(0, MAX_HTML_CHARS);
  // ASCII only: lowercasing some other letters changes the length, and positions must match `html`.
  const lower = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  const out: string[] = [];
  /** Where <main> and <article> begin and last end, as positions in the output. */
  const parts: Partial<Record<string, { from: number; to?: number }>> = {};
  const unclosed = new Set<string>();
  let i = 0;
  while (i < html.length) {
    const open = html.indexOf('<', i);
    out.push(html.slice(i, open < 0 ? html.length : open));
    if (open < 0) break;
    if (html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    const match = /^<(\/?)([a-z][a-z0-9]*|[!?])/.exec(lower.slice(open, open + 24));
    if (!match) { out.push('<'); i = open + 1; continue; }
    const end = html.indexOf('>', open);
    if (end < 0) break;
    const closing = match[1] === '/';
    const name = match[2]!;
    i = end + 1;
    if (!closing && DROPPED.has(name) && !unclosed.has(name)) {
      const close = lower.indexOf(`</${name}`, i);
      if (close >= 0) { i = close; continue; }
      unclosed.add(name);
    }
    if (name === 'main' || name === 'article') {
      const part = parts[name];
      if (!closing && !part) parts[name] = { from: out.length };
      else if (closing && part) part.to = out.length;
    }
    out.push(tagText(name, closing));
  }
  const main = [parts.main, parts.article].find((part) => part?.to !== undefined);
  const text = tidy(decodeEntities(out.slice(main?.from, main?.to).join(''))).slice(0, MAX_SOURCE_CHARS);
  return { text, chars: text.length, title: titleOf(html, lower) };
}

export interface PageImage { readonly url: string; readonly alt: string }
const MAX_TAG_CHARS = 4000;
const MAX_IMAGE_TAGS = 400;
const MAX_PAGE_IMAGES = 15;
/** Smaller ones are icons and buttons. */
const MIN_IMAGE_SIDE = 90;

const attribute = (tag: string, name: string): string => {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag);
  return decodeEntities(match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
};

/** The pictures on a web page that are worth showing, with what the page says about them. One forward pass, like `htmlToText`. */
export function imagesIn(page: string, base: string): PageImage[] {
  const html = page.slice(0, MAX_HTML_CHARS);
  const lower = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  const found = new Map<string, PageImage>();
  let at = 0;
  for (let seen = 0; seen < MAX_IMAGE_TAGS && found.size < MAX_PAGE_IMAGES; seen += 1) {
    const open = lower.indexOf('<img', at);
    const end = open < 0 ? -1 : html.indexOf('>', open);
    if (end < 0) break;
    at = end + 1;
    const tag = html.slice(open, Math.min(end, open + MAX_TAG_CHARS));
    // Pages that load pictures late keep the real address beside a placeholder.
    const source = attribute(tag, 'data-src') || attribute(tag, 'src');
    const sides = [attribute(tag, 'width'), attribute(tag, 'height')].map(Number).filter((side) => side > 0);
    if (!source || /^data:|\.svg(?:[?#]|$)/i.test(source) || sides.some((side) => side < MIN_IMAGE_SIDE)) continue;
    let url: URL;
    try { url = new URL(source, base); } catch { continue; }
    if (/^https?:$/.test(url.protocol) && !found.has(url.href)) found.set(url.href, { url: url.href, alt: attribute(tag, 'alt').replace(/\s+/g, ' ').slice(0, 160) });
  }
  return [...found.values()];
}

export function plainText(raw: string): ExtractedText {
  const text = tidy(raw.replaceAll('\0', '')).slice(0, MAX_SOURCE_CHARS);
  return { text, chars: text.length };
}

export const isPdf = (bytes: Uint8Array): boolean => Buffer.from(bytes.subarray(0, 1024)).includes('%PDF-');

/** Document titles that name the tool or file rather than the work. */
const JUNK_TITLE = /^(untitled|microsoft word|document\d*$|title$)|\.(docx?|pdf|tex|dvi|indd)$/i;

/** One page's text, read as a stream so that an oversized page is abandoned rather than held in memory. */
async function pageText(page: PDFPageProxy, max: number): Promise<string> {
  const reader = (page.streamTextContent() as ReadableStream<TextContent>).getReader();
  let text = '';
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    text += next.value.items.map((item) => ('str' in item ? `${item.str}${item.hasEOL ? '\n' : ''}` : '')).join('');
    if (text.length >= max) { await reader.cancel(new Error('enough text')); break; }
  }
  return text.slice(0, max);
}

/** Text of each page under a `[page N]` line. A scanned PDF gives page marks with no text (`chars` near 0). */
export async function pdfToText(bytes: Uint8Array): Promise<ExtractedText> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  // A copy: PDF.js takes ownership of the buffer it is given. The character maps are needed for Chinese, Japanese and Korean text.
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, verbosity: 0, cMapUrl: `${PDFJS_ROOT}cmaps/`, cMapPacked: true, standardFontDataUrl: `${PDFJS_ROOT}standard_fonts/` });
  try {
    const doc = await task.promise;
    if (doc.numPages > MAX_PDF_PAGES) throw new LibraryInputError(`That PDF has ${doc.numPages} pages. Add one with up to ${MAX_PDF_PAGES}, or split it.`);
    const pages: string[] = [];
    const deadline = Date.now() + PDF_DEADLINE_MS;
    let total = 0;
    // A small file can unpack to gigabytes of text, so reading stops at the limit rather than trimming afterwards.
    for (let number = 1; number <= doc.numPages && total < MAX_SOURCE_CHARS; number += 1) {
      if (Date.now() > deadline) throw new LibraryInputError('That PDF takes too long to read. Add its text or a smaller file instead.');
      const page = await doc.getPage(number);
      const raw = await pageText(page, MAX_SOURCE_CHARS - total);
      total += raw.length;
      // Words split across lines are joined, so searching for them works.
      pages.push(tidy(raw).replace(/([a-z])-\n([a-z])/g, '$1$2'));
      page.cleanup();
    }
    const info = (await doc.getMetadata().catch(() => undefined))?.info as { Title?: unknown } | undefined;
    const named = typeof info?.Title === 'string' ? info.Title.replace(/\s+/g, ' ').trim() : '';
    const text = pages.map((page, index) => `[page ${index + 1}]\n${page}`).join('\n\n').slice(0, MAX_SOURCE_CHARS);
    return { text, chars: pages.reduce((sum, page) => sum + page.length, 0), pages: doc.numPages, title: named.length > 5 && !JUNK_TITLE.test(named) ? named : undefined };
  } catch (error) {
    if (error instanceof LibraryInputError) throw error;
    const locked = (error as { name?: string }).name === 'PasswordException';
    if (!locked) console.error('[research] PDF could not be read:', (error as Error).message);
    throw new LibraryInputError(locked ? 'That PDF is password protected. Remove the password and add it again.' : 'That PDF could not be read. It may be damaged.');
  } finally {
    await task.destroy();
  }
}
