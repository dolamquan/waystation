import type { PaperResult } from '../../shared/research.ts';
import { LibraryInputError } from '../library/types.ts';
import { guardedFetch } from '../library/guardedFetch.ts';
import { assertResolvedHostAllowed } from '../library/urlGuard.ts';
import { decodeEntities } from './extract.ts';

/** Downloads sources the operator adds by link, and searches arXiv. No keys or accounts are involved. */

export const MAX_SOURCE_BYTES = 40 * 1024 * 1024;
const MAX_FEED_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 6;
const FETCH_TIMEOUT_MS = 45_000;
const SEARCH_LIMIT = 12;
const ARXIV_API = 'https://export.arxiv.org/api/query';
const ARXIV_ID = /(?:^https?:\/\/(?:www\.|export\.)?arxiv\.org\/(?:abs|pdf|html)\/|^arxiv:\s*|^)((?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})(?:v\d+)?)(?:\.pdf)?\/?(?:[?#].*)?$/i;
const DOI = /^(?:doi:\s*)?(10\.\d{4,9}\/\S+)$/i;

export type Fetcher = typeof fetch;

export interface Download {
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly url: string;
  /** What the server calls the file. */
  readonly fileName?: string;
}

/** The server answered, but with an error. */
export class DownloadRefused extends LibraryInputError {
  constructor(readonly status: number, message: string) { super(message); }
}

function fileNameOf(header: string | null): string | undefined {
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header ?? '')?.[1];
  try { if (encoded) return decodeURIComponent(encoded.trim()); } catch { /* A name that is not valid is no name. */ }
  return /filename="([^"]+)"/i.exec(header ?? '')?.[1];
}

export const arxivIdOf = (raw: string): string | undefined => ARXIV_ID.exec(raw.trim())?.[1];

/** What to download for a typed link, arXiv id or DOI. */
export function sourceUrl(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  const arxiv = arxivIdOf(text);
  if (arxiv) return `https://arxiv.org/pdf/${arxiv}`;
  const doi = DOI.exec(text)?.[1];
  let url: URL;
  try { url = new URL(doi ? `https://doi.org/${doi}` : text); } catch { throw new LibraryInputError('Paste a web link, an arXiv id or a DOI.'); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.href.length > 2000) throw new LibraryInputError('Paste an ordinary http or https link.');
  url.hash = '';
  return url.href;
}

async function readCapped(response: Response, max: number): Promise<Uint8Array> {
  const tooLarge = () => new LibraryInputError(`That file is larger than ${Math.round(max / 1024 / 1024)} MB.`);
  if (Number(response.headers.get('content-length') ?? 0) > max) throw tooLarge();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > max) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Redirects are followed by hand so every hop is checked against private and loopback addresses. */
export async function download(startUrl: string, send: Fetcher = guardedFetch, max = MAX_SOURCE_BYTES, accept = 'application/pdf,text/html;q=0.9,text/plain;q=0.8,*/*;q=0.5'): Promise<Download> {
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  let url: URL;
  try { url = new URL(startUrl); } catch { throw new LibraryInputError('That link is not valid.'); }
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!/^https?:$/.test(url.protocol)) throw new LibraryInputError('That link leads to an unsupported address.');
      await assertResolvedHostAllowed(url.hostname, 'The source link');
      const response = await send(url, { redirect: 'manual', signal, headers: {
        'user-agent': 'Mozilla/5.0 (compatible; Waystation)', accept,
      } });
      const next = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
      if (next) {
        await response.body?.cancel();
        url = new URL(next, url);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        const refused = response.status === 401 || response.status === 403;
        throw new DownloadRefused(response.status, refused ? 'That site refused the download. Save the page or PDF yourself and add the file.' : `That link answered with an error (${response.status}).`);
      }
      return { bytes: await readCapped(response, max), contentType: response.headers.get('content-type') ?? '', url: url.href, fileName: fileNameOf(response.headers.get('content-disposition')) };
    }
  } catch (error) {
    if (error instanceof LibraryInputError) throw error;
    throw new LibraryInputError(signal.aborted ? 'That link took too long to answer.' : 'That link could not be reached. Check the address and your connection.');
  }
  throw new LibraryInputError('That link redirects too many times.');
}

const field = (entry: string, tag: string): string => decodeEntities(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`).exec(entry)?.[1] ?? '').replace(/\s+/g, ' ').trim();

export function parseArxivFeed(xml: string): PaperResult[] {
  return xml.split('<entry>').slice(1).flatMap((entry) => {
    const id = arxivIdOf(field(entry, 'id'));
    const title = field(entry, 'title');
    if (!id || !title) return [];
    const names = [...entry.matchAll(/<name>([^<]*)<\/name>/g)].map((match) => decodeEntities(match[1]!).trim());
    const authors = names.length > 4 ? `${names.slice(0, 3).join(', ')} et al.` : names.join(', ');
    return [{ title, authors, year: field(entry, 'published').slice(0, 4), abstract: field(entry, 'summary'), url: `https://arxiv.org/abs/${id}` }];
  });
}

async function arxiv(params: Record<string, string>, send: Fetcher): Promise<PaperResult[]> {
  const { bytes } = await download(`${ARXIV_API}?${new URLSearchParams(params)}`, send, MAX_FEED_BYTES);
  return parseArxivFeed(Buffer.from(bytes).toString('utf8'));
}

export async function searchPapers(raw: unknown, send: Fetcher = guardedFetch): Promise<PaperResult[]> {
  const words = (typeof raw === 'string' ? raw : '').match(/[\p{L}\p{N}][\p{L}\p{N}.-]*/gu)?.slice(0, 12) ?? [];
  if (!words.length) throw new LibraryInputError('Enter something to search for.');
  return arxiv({ search_query: words.map((word) => `all:"${word}"`).join(' AND '), sortBy: 'relevance', max_results: String(SEARCH_LIMIT) }, send);
}

/** Title, authors and year of an arXiv paper; undefined when arXiv does not answer (the paper is still added). */
export async function arxivDetails(id: string, send: Fetcher = guardedFetch): Promise<PaperResult | undefined> {
  try { return (await arxiv({ id_list: id }, send))[0]; }
  catch (error) { console.error('[research] arXiv details unavailable:', (error as Error).message); return undefined; }
}
