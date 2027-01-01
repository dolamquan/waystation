import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { guardedFetch, guardedLookup } from '../daemon/library/guardedFetch.ts';
import { download } from '../daemon/research/fetchSource.ts';

const servers: Server[] = [];
afterEach(() => { delete process.env.WAYSTATION_ALLOW_PRIVATE_FETCH; for (const server of servers.splice(0)) server.close(); });

async function serve(): Promise<{ port: number; hits: () => number }> {
  let hits = 0;
  const server = createServer((req, res) => {
    hits += 1;
    if (req.url === '/gzip') { res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' }); res.end(gzipSync('unpacked '.repeat(1000))); }
    else if (req.url === '/broken') { res.writeHead(200, { 'content-encoding': 'gzip' }); res.end('not gzip'); }
    else if (req.url === '/moved') { res.writeHead(302, { location: '/gzip' }); res.end(); }
    else if (req.url === '/none') { res.writeHead(204); res.end(); }
    else { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('plain'); }
  });
  servers.push(server);
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  return { port: (server.address() as AddressInfo).port, hits: () => hits };
}

describe('a guarded request', () => {
  it('checks the address it connects to, not only the one seen before', async () => {
    const { port, hits } = await serve();
    // `localhost` stands for a name that looked public when it was checked and leads here now.
    await expect(guardedFetch(`http://localhost:${port}/`)).rejects.toThrow(/loopback/);
    expect(hits()).toBe(0);
  });

  it('does not connect when the name cannot be looked up', async () => {
    const error = await new Promise((done) => { guardedLookup('no-such-host.invalid', { all: true }, (cause) => done(cause)); });
    expect(error).toBeInstanceOf(Error);
  });

  it('reads plain, packed, empty and moved answers', async () => {
    const { port } = await serve();
    process.env.WAYSTATION_ALLOW_PRIVATE_FETCH = '1';
    const at = `http://localhost:${port}`;
    expect(await (await guardedFetch(at)).text()).toBe('plain');
    expect((await guardedFetch(`${at}/none`)).status).toBe(204);
    expect((await guardedFetch(`${at}/moved`)).headers.get('location')).toBe('/gzip');
    expect(Buffer.from((await download(`${at}/moved`)).bytes).toString()).toBe('unpacked '.repeat(1000));
    // The limit counts what comes out, so a small packed file cannot fill the memory.
    await expect(download(`${at}/gzip`, undefined, 2000)).rejects.toThrow(/larger/);
    await expect(download(`${at}/broken`)).rejects.toThrow(/could not be reached/);
  });
});
