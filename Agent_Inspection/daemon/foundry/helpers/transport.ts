import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { getCACertificates } from 'node:tls';

const TIMEOUT_MS = 30_000;
const MAX_ANSWER_BYTES = 600 * 1024 * 1024;

export interface PostOptions { readonly body?: Buffer; readonly headers?: Readonly<Record<string, string>>; readonly signal?: AbortSignal; readonly maxBytes?: number }
export interface Answer { readonly status: number; readonly body: Buffer }
export type Post = (url: string, options: PostOptions) => Promise<Answer>;

/** Also the certificates Windows trusts, because virus scanners and company networks put their own in between. */
let trusted: string[] | undefined;
const authorities = (): string[] => (trusted ??= [...getCACertificates('default'), ...getCACertificates('system')]);

/** One request to the center. Redirects are not followed, so the key only ever goes to the address the owner entered. */
export const post: Post = (url, { body = Buffer.alloc(0), headers = {}, signal, maxBytes = MAX_ANSWER_BYTES }) => new Promise((resolve, reject) => {
  const target = new URL(url);
  const secure = target.protocol === 'https:';
  const request = (secure ? httpsRequest : httpRequest)(target, {
    // The gateway asks every sender where it comes from.
    method: 'POST', headers: { origin: target.origin, 'content-type': 'application/octet-stream', 'content-length': body.length, ...headers },
    timeout: TIMEOUT_MS, signal, ...(secure ? { ca: authorities() } : {}),
  }, response => {
    const chunks: Buffer[] = [];
    let size = 0;
    response.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) request.destroy(new Error('The answer is too large.'));
      else chunks.push(chunk);
    });
    response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks) }));
    response.on('error', reject);
  });
  request.on('timeout', () => request.destroy(new Error('It did not answer in time.')));
  request.on('error', reject);
  request.end(body);
});
