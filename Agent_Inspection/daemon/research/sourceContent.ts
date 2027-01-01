import type { ResearchSource } from '../../shared/research.ts';
import { LibraryInputError } from '../library/types.ts';
import { htmlToText, imagesIn, isPdf, pdfToText, plainText, type ExtractedText, type PageImage } from './extract.ts';
import { arxivDetails, arxivIdOf, download, MAX_SOURCE_BYTES, sourceUrl, type Fetcher } from './fetchSource.ts';
import { googleLink, type GoogleLink, type GoogleText } from './googleDocs.ts';

/** Turns a link or a file into the text and details of a source. */

export interface NewSource {
  readonly extracted: ExtractedText;
  readonly kind: ResearchSource['kind'];
  readonly title: string;
  readonly url?: string;
  readonly authors?: string;
  readonly year?: string;
  readonly pdf?: Uint8Array;
  readonly vaultId?: string;
  readonly vaultPath?: string;
  readonly googleDoc?: boolean;
  /** Pictures on a web page. */
  readonly pictures?: readonly PageImage[];
}

const fail = (message: string): never => { throw new LibraryInputError(message); };

/** The address a source is known by, however its link was written. */
export function addressOf(raw: unknown): string {
  const google = googleLink(raw);
  if (google) return google.url;
  const target = sourceUrl(raw);
  const arxiv = arxivIdOf(target);
  return arxiv ? `https://arxiv.org/abs/${arxiv}` : target;
}

export async function readLink(raw: unknown, send: Fetcher | undefined, readGoogle: (link: GoogleLink) => Promise<GoogleText>, maxBytes = MAX_SOURCE_BYTES): Promise<NewSource> {
  const url = addressOf(raw);
  const google = googleLink(raw);
  if (google) {
    const { extracted, title } = await readGoogle(google);
    return { extracted, kind: 'web', url, title: title || 'Google document', googleDoc: true };
  }
  const arxiv = arxivIdOf(url);
  const [file, paper] = await Promise.all([download(sourceUrl(raw), send, maxBytes), arxiv ? arxivDetails(arxiv, send) : undefined]);
  const details = paper ? { title: paper.title, authors: paper.authors, year: paper.year } : undefined;
  if (isPdf(file.bytes)) {
    const extracted = await pdfToText(file.bytes);
    return { extracted, pdf: file.bytes, kind: 'pdf', url, title: extracted.title ?? url, ...details };
  }
  if (!/^(text\/|application\/(xhtml|xml|json))/i.test(file.contentType)) fail('That link is not a web page, a PDF or text.');
  const text = Buffer.from(file.bytes).toString('utf8');
  const isHtml = /html/i.test(file.contentType);
  const extracted = isHtml ? htmlToText(text) : plainText(text);
  return { extracted, kind: 'web', url, title: extracted.title?.slice(0, 300) ?? url, ...details, ...(isHtml ? { pictures: imagesIn(text, file.url) } : {}) };
}

export async function readFile(name: string, bytes: Buffer): Promise<NewSource> {
  if (!bytes.length) fail('That file is empty.');
  if (bytes.length > MAX_SOURCE_BYTES) fail(`Add files up to ${MAX_SOURCE_BYTES / 1024 / 1024} MB.`);
  const title = name.replace(/\.[a-z0-9]{1,5}$/i, '');
  if (isPdf(bytes)) {
    const extracted = await pdfToText(bytes);
    return { extracted, pdf: bytes, kind: 'pdf', title: extracted.title ?? title };
  }
  if (bytes.includes(0)) fail('Add a PDF, Markdown, HTML or plain text file.');
  const text = bytes.toString('utf8');
  const extracted = /\.html?$/i.test(name) ? htmlToText(text) : plainText(text);
  return { extracted, kind: 'text', title: extracted.title ?? title };
}
