import { lookup as resolveHost } from 'node:dns';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction } from 'node:net';
import { pipeline, Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { assertAllowedAddress } from './urlGuard.ts';

/**
 * A GET that checks the address it really connects to. Checking a name before an ordinary `fetch` leaves a gap: the name
 * is looked up again for the connection, and its owner can answer with an address in this network the second time.
 */

/** Looks a name up once, and only hands on addresses that may be used. A name that cannot be looked up is not connected to. */
export const guardedLookup: LookupFunction = (hostname, options, callback) => {
  resolveHost(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) { callback(error, '', 0); return; }
    try { for (const { address } of addresses) assertAllowedAddress(address, 'The link'); }
    catch (refusal) { callback(refusal as NodeJS.ErrnoException, '', 0); return; }
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0]!.address, addresses[0]!.family);
  });
};

const DECODERS: Readonly<Record<string, () => NodeJS.ReadWriteStream>> = { gzip: createGunzip, 'x-gzip': createGunzip, deflate: createInflate, br: createBrotliDecompress };
const WITHOUT_BODY: ReadonlySet<number> = new Set([204, 205, 304]);

function bodyOf(message: IncomingMessage): ReadableStream {
  const decoder = DECODERS[String(message.headers['content-encoding'] ?? '').toLowerCase()]?.();
  // An error on the way ends the decoded stream too, and its reader sees it.
  const stream = decoder ? pipeline(message, decoder, () => {}) as unknown as Readable : message;
  return Readable.toWeb(stream) as ReadableStream;
}

/** Redirects are never followed: the caller checks each new address first. */
export const guardedFetch = ((input: string | URL, { headers, signal }: RequestInit = {}) => new Promise<Response>((resolve, reject) => {
  const url = new URL(input);
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const request = send(url, { headers: { 'accept-encoding': 'gzip, br, deflate', ...headers as Record<string, string> }, signal: signal ?? undefined, lookup: guardedLookup, agent: false }, (message) => {
    const status = message.statusCode ?? 502;
    const received = new Headers();
    for (const [name, value] of Object.entries(message.headers)) if (value !== undefined && name !== 'content-encoding') received.set(name, String(value));
    // The length is that of the packed body.
    if (message.headers['content-encoding']) received.delete('content-length');
    if (WITHOUT_BODY.has(status)) { message.resume(); resolve(new Response(null, { status, headers: received })); return; }
    try { resolve(new Response(bodyOf(message), { status, headers: received })); } catch (error) { message.destroy(); reject(error as Error); }
  });
  request.on('error', reject);
  request.end();
})) as typeof fetch;
