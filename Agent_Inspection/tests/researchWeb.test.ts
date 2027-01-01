import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Agent } from '../daemon/domain/types.ts';
import { providerRequest } from '../daemon/connectors/providers.ts';
import type { ConnectorBroker } from '../daemon/connectors/broker.ts';
import { LibraryIndex } from '../daemon/knowledge/libraryIndex.ts';
import { Vaults } from '../daemon/knowledge/vaults.ts';
import type { HostTool, ResearchAccess } from '../daemon/managed/types.ts';
import { researchViolation } from '../daemon/managed/researchGuard.ts';
import { imagesIn } from '../daemon/research/extract.ts';
import { GoogleDocs, googleLink } from '../daemon/research/googleDocs.ts';
import { ResearchService } from '../daemon/research/service.ts';
import { TowerStore } from '../daemon/store/db.ts';
import { findEvidence, takeQuotes } from '../shared/evidence.ts';
import { splitCitations } from '../shared/research.ts';
import { parseResearchNote, serializeResearchNote } from '../shared/researchNote.ts';
import { researchBlocks } from '../shared/researchText.ts';
import { makeAgent, tempDir } from './helpers.ts';

const SITE = 'https://93.184.216.34';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const page = (body: string, title = 'Report') => new Response(`<title>${title}</title><main><p>${body}</p><img src="/chart.png" alt="A chart"></main>`, { headers: { 'content-type': 'text/html' } });
const DOC_ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
const DOC = `https://docs.google.com/document/d/${DOC_ID}/edit`;

function setup(send: (url: string) => Response = () => page('The rate rose to 4.2% in May.'), connectors?: ConnectorBroker) {
  const root = tempDir('research-web-');
  const agents = new Map<string, Agent>();
  const accesses: ResearchAccess[] = [];
  const store = new TowerStore(':memory:');
  const fetched = vi.fn(async (url: unknown) => send(String(url)));
  const prompts: string[] = [];
  const service = new ResearchService({
    store, root, send: fetched as typeof fetch, connectors, vault: () => undefined, audit: () => {},
    vaults: new Vaults({ store, index: new LibraryIndex(':memory:'), audit: () => {} }),
    liveAgent: (id) => agents.get(id), savedAgent: (id) => agents.get(id),
    launch: (request, id, access) => { prompts.push(String(request.prompt)); accesses.push(access); const agent = makeAgent({ id, status: 'idle', sessionId: 's' }); agents.set(id, agent); return agent; },
    instruct: async (_id, text) => { prompts.push(text); }, setModel: async () => {}, stop: async () => {},
  });
  const { id } = service.create({ title: 'Rates' });
  const tool = (name: string): HostTool['run'] => accesses[0]!.tools.find((item) => item.name === name)!.run;
  return { service, id, dir: join(root, id), fetched, prompts, access: () => accesses[0]!, tool };
}

describe('what an answer may use', () => {
  it('switches the web on and off with each question, and remembers the choice', async () => {
    const { service, id, prompts, access, tool } = setup();
    await service.addSource(id, { title: 'Mine', text: 'x' });
    await service.ask(id, { text: 'One' });
    expect(prompts[0]).toContain('This answer may use: the sources only');
    expect(access().mayUseWeb()).toBe(false);
    await expect(tool('web_read')({ url: SITE })).rejects.toThrow(/limited/);
    await service.ask(id, { text: 'Two', scope: 'web' });
    expect(prompts[1]).toContain('the sources and the web');
    expect(access().mayUseWeb()).toBe(true);
    expect(service.snapshot(id).project.scope).toBe('web');
    await service.ask(id, { text: 'Three', scope: 'sources' });
    expect(access().mayUseWeb()).toBe(false);
    await expect(service.ask(id, { text: 'Four', scope: 'everything' })).rejects.toThrow(/may use/);
  });

  it('lets "Find sources" search the web without changing the choice', async () => {
    const { service, id, access } = setup();
    await service.addSource(id, { title: 'Mine', text: 'x' });
    await service.ask(id, { task: 'find', scope: 'sources' });
    expect(access().mayUseWeb()).toBe(true);
    expect(service.snapshot(id).project.scope).toBe('sources');
  });

  it('ends the leave to use the web with the answer', async () => {
    const { service, id, access } = setup();
    await service.ask(id, { text: 'x', scope: 'web' });
    const agentId = service.snapshot(id).agent!.id;
    service.observe({ agentId, ts: 1, kind: 'assistant', summary: 'Working on it' });
    expect(access().mayUseWeb()).toBe(true);
    service.observe({ agentId, ts: 2, kind: 'status', summary: 'turn complete (success)' });
    expect(access().mayUseWeb()).toBe(false);
  });

  it('refuses saved web pages by every way of reading, when only the sources may be used', async () => {
    const { service, id, dir, tool } = setup();
    await service.addSource(id, { title: 'Mine', text: 'x' });
    await service.ask(id, { text: 'x', scope: 'web' });
    await tool('web_read')({ url: SITE });
    expect(await tool('library_read')({ path: 'W1' })).toContain('4.2%');
    await service.ask(id, { text: 'x', scope: 'sources' });
    await expect(tool('library_read')({ path: 'W1' })).rejects.toThrow(/left out/);
    for (const [name, input] of [['Read', { file_path: 'sources/W1.md' }], ['Grep', { pattern: 'x' }], ['Grep', { pattern: 'x', path: 'sources' }]] as const) {
      expect(researchViolation(name, input, dir), name).toMatch(/left out/);
      expect(researchViolation(name, input, dir, { mayUseWeb: true }), name).toBeUndefined();
    }
    for (const path of ['sources/S1.md', 'notes']) expect(researchViolation('Grep', { pattern: 'x', path }, dir), path).toBeUndefined();
  });

  it('sends one question at a time', async () => {
    const { service, id } = setup();
    const both = await Promise.allSettled([service.ask(id, { text: 'a', scope: 'web' }), service.ask(id, { text: 'b', scope: 'sources' })]);
    expect(both.map((item) => item.status)).toEqual(['fulfilled', 'rejected']);
  });

  it('keeps pages opened earlier out of an answer from the sources', async () => {
    const { service, id, tool, prompts } = setup(() => page('The zebra index rose in May.'));
    await service.addSource(id, { title: 'Mine', text: 'The zebra index is a measure of stripes.' });
    await service.ask(id, { text: 'Start', scope: 'web' });
    await tool('web_read')({ url: SITE });
    await service.ask(id, { text: 'What is the zebra index?', scope: 'web' });
    expect(prompts.at(-1)).toMatch(/\[W1\]/);
    await service.ask(id, { text: 'What is the zebra index?', scope: 'sources' });
    expect(prompts.at(-1)).toContain('[S1]');
    expect(prompts.at(-1)).not.toContain('[W1]');
  });
});

describe('web pages', () => {
  it('keeps what was read, so that a quote of it can be checked', async () => {
    const { service, id, dir, tool } = setup();
    await service.ask(id, { text: 'Rate?', scope: 'web' });
    const answer = await tool('web_read')({ url: `${SITE}/report` });
    expect(answer).toMatch(/^W1: Report\n/);
    expect(answer).toContain(`- ${SITE}/chart.png (A chart)`);
    const { quotes, text } = takeQuotes('It rose [W1 "rose to 4.2% in May"].');
    expect(splitCitations(text)[1]).toMatchObject({ source: 'W1', quote: 0 });
    expect(findEvidence(service.readSource(id, 'W1').text, { quote: quotes[0], claim: '' }).kind).toBe('quote');
    expect(readFileSync(join(dir, 'SOURCES.md'), 'utf8')).toMatch(/Web pages opened earlier[\s\S]*W1: Report/);
  });

  it('gives a page one id, also when it is opened twice at once', async () => {
    const { service, id, tool } = setup();
    await service.ask(id, { text: 'x', scope: 'web' });
    await Promise.all([tool('web_read')({ url: `${SITE}/a` }), tool('web_read')({ url: `${SITE}/a` }), tool('web_read')({ url: `${SITE}/b` })]);
    expect(service.snapshot(id).project.webPages?.map((item) => item.id)).toEqual(['W1', 'W2']);
  });

  it('names a page that is already a source by that id', async () => {
    const { service, id, tool, fetched } = setup();
    await service.addSource(id, { url: `${SITE}/a` });
    await service.ask(id, { text: 'x', scope: 'web' });
    const again = await tool('web_read')({ url: `${SITE}/a#part` });
    expect(again).toMatch(/^S1: /);
    expect(again).toContain('/chart.png (A chart)');
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it('becomes a source as it was read, and stays for earlier citations', async () => {
    const { service, id, tool, fetched } = setup();
    await service.ask(id, { text: 'x', scope: 'web' });
    await tool('web_read')({ url: `${SITE}/a` });
    const source = await service.addSource(id, { webPage: 'W1' });
    expect(source).toMatchObject({ id: 'S1', title: 'Report', url: `${SITE}/a` });
    expect(service.readSource(id, 'S1').text).toBe(service.readSource(id, 'W1').text);
    expect(fetched).toHaveBeenCalledTimes(1);
    await expect(service.addSource(id, { webPage: 'W1' })).rejects.toThrow(/already here as S1/);
    service.removeSource(id, 'W1');
    expect(service.snapshot(id).project).toMatchObject({ webPages: [], sources: [{ id: 'S1' }] });
  });

  it('refuses addresses on this machine and pages without text', async () => {
    const { service, id, tool } = setup(() => new Response('<script>x</script>', { headers: { 'content-type': 'text/html' } }));
    await service.ask(id, { text: 'x', scope: 'web' });
    await expect(tool('web_read')({ url: 'http://127.0.0.1:4317/' })).rejects.toThrow(/loopback/);
    await expect(tool('web_read')({ url: SITE })).rejects.toThrow(/No readable text/);
    expect(service.snapshot(id).project.webPages ?? []).toEqual([]);
  });
});

describe('pictures', () => {
  it('finds the pictures of a page that are worth showing', () => {
    expect(imagesIn('<img src="/a.png" alt="A &amp; B"><img width=16 src=icon.png><IMG data-src="b.jpg" src="data:x"><img src="logo.svg"><img src="/a.png">', `${SITE}/x/`))
      .toEqual([{ url: `${SITE}/a.png`, alt: 'A & B' }, { url: `${SITE}/x/b.jpg`, alt: '' }]);
    const started = Date.now();
    imagesIn('<img '.repeat(400_000), SITE);
    imagesIn('<img src=x>'.repeat(200_000), SITE);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('keeps a picture from the web and serves only what the project holds', async () => {
    const { service, id, dir, tool } = setup((url) => (url.endsWith('.png') ? new Response(PNG) : url.endsWith('.fake') ? new Response('<svg onload=alert(1)>', { headers: { 'content-type': 'image/png' } }) : page('Text')));
    await service.ask(id, { text: 'x', scope: 'web' });
    await expect(tool('web_image')({ url: `${SITE}/c.png`, page: 'W1' })).rejects.toThrow(/web_read first/);
    await tool('web_read')({ url: `${SITE}/a` });
    expect(await tool('web_image')({ url: `${SITE}/c.png`, page: 'W1' })).toContain('(images/I1.png)');
    expect(service.image(id, 'I1')).toEqual({ type: 'image/png', data: PNG.toString('base64'), pageUrl: `${SITE}/a` });
    expect(existsSync(join(dir, 'images', 'I1.png'))).toBe(true);
    await expect(tool('web_image')({ url: `${SITE}/c.fake`, page: 'W1' })).rejects.toThrow(/not a PNG/);
    for (const name of ['I2', '../SOURCES', 'I1.png']) expect(() => service.image(id, name), name).toThrow(/not in this project/);
  });

  it('sends pictures with a question and keeps them in the conversation', async () => {
    const { service, id, prompts } = setup();
    await service.ask(id, { images: [{ data: PNG.toString('base64') }] });
    const path = /\[Image #1: ([^\]]+)\]/.exec(prompts[0]!)?.[1];
    try {
      expect(existsSync(path!)).toBe(true);
      expect(service.snapshot(id).messages[0]).toMatchObject({ role: 'you', images: ['I1'] });
      await expect(service.ask(id, { text: 'x', images: [{ data: 'bm90IGFuIGltYWdl' }] })).rejects.toThrow(/not a PNG/);
    } finally { if (path) rmSync(path, { force: true }); }
  });

  it('draws kept pictures and pages of a paper, and never a picture straight from the web', () => {
    expect(researchBlocks('![A chart [W1]](images/I3.png)')).toEqual([{ kind: 'image', id: 'I3', caption: 'A chart [W1]' }]);
    expect(researchBlocks('![Figure 2 [S1 p.4]](sources/S1.pdf#page=4)')).toEqual([{ kind: 'figure', source: 'S1', page: 4, caption: 'Figure 2 [S1 p.4]' }]);
    for (const text of ['![x](https://evil.example/?q=secret)', '![x](images/../../I1.png)', '![x](images/I1.svg)']) expect(researchBlocks(text)[0]!.kind, text).toBe('text');
  });

  it('keeps pictures and web citations as written while a note is edited', () => {
    const note = 'Claim [W2 p.3].\n\n![A chart [W1]](images/I3.png)\n\n![Fig](sources/S1.pdf#page=4)\n\nEnd';
    expect(serializeResearchNote(parseResearchNote(note))).toBe(note);
  });
});

describe('Google Docs', () => {
  const text = (body: string) => new Response(body, { headers: { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="x.txt"; filename*=UTF-8\'\'My%20plan.txt' } });
  const account = { id: 'a', project: '', provider: 'drive', label: 'Google Docs for Research', tools: ['drive_search', 'drive_metadata', 'drive_export', 'drive_save_doc'], status: 'connected', createdAt: 1 };
  const brokerWith = (invoke: (name: string, input: Record<string, unknown>) => unknown) => ({ accountsFor: () => [account], operatorInvoke: vi.fn(async (_id: string, name: string, input: Record<string, unknown>) => invoke(name, input)) }) as unknown as ConnectorBroker;

  it('understands document links', () => {
    expect(googleLink(`https://docs.google.com/document/u/0/d/${DOC_ID}/edit?usp=sharing#heading=h.1`)).toEqual({ kind: 'document', id: DOC_ID, url: DOC });
    for (const other of ['https://docs.google.com/forms/d/abc', `https://evil.example/document/d/${DOC_ID}`, `http://docs.google.com.evil.example/document/d/${DOC_ID}`, undefined]) expect(googleLink(other)).toBeUndefined();
  });

  it('keeps to the tab of a spreadsheet that was linked', async () => {
    const sheet = `https://docs.google.com/spreadsheets/d/${DOC_ID}/edit`;
    expect(googleLink(`${sheet}?gid=77#gid=77`)).toMatchObject({ url: `${sheet}#gid=77`, tab: '77' });
    expect(googleLink(`${sheet}#gid=0`)!.url).toBe(sheet);
    process.env.WAYSTATION_ALLOW_PRIVATE_FETCH = '1';
    try {
      const { service, id, fetched } = setup(() => text('a,b'));
      await service.addSource(id, { url: `${sheet}#gid=77` });
      expect(String(fetched.mock.calls[0]![0])).toContain('export?format=csv&gid=77');
    } finally { delete process.env.WAYSTATION_ALLOW_PRIVATE_FETCH; }
  });

  it('adds a shared document without an account, and updates it', async () => {
    process.env.WAYSTATION_ALLOW_PRIVATE_FETCH = '1';
    try {
      let body = '\uFEFFFirst version';
      const { service, id } = setup(() => text(body));
      expect(await service.addSource(id, { url: `${DOC}?usp=sharing` })).toMatchObject({ title: 'My plan', url: DOC, googleDoc: true });
      expect(service.readSource(id, 'S1').text).toBe('First version');
      body = 'Second version';
      await service.refreshSource(id, 'S1');
      expect(service.readSource(id, 'S1').text).toBe('Second version');
      body = '';
      await expect(service.refreshSource(id, 'S1')).rejects.toThrow(/empty/);
      expect(service.readSource(id, 'S1').text).toBe('Second version');
    } finally { delete process.env.WAYSTATION_ALLOW_PRIVATE_FETCH; }
  });

  it('reads a private document for the operator, but not for the agent', async () => {
    process.env.WAYSTATION_ALLOW_PRIVATE_FETCH = '1';
    try {
      const broker = brokerWith((name) => (name === 'drive_export' ? { text: 'Private words' } : { name: 'Secret plan' }));
      const { service, id, tool } = setup(() => new Response('<title>Sign in</title>', { headers: { 'content-type': 'text/html' } }), broker);
      await service.ask(id, { text: 'x', scope: 'web' });
      await expect(tool('web_read')({ url: DOC })).rejects.toThrow(/private/);
      expect(broker.operatorInvoke).not.toHaveBeenCalled();
      expect(await service.addSource(id, { url: DOC })).toMatchObject({ title: 'Secret plan' });
      expect(service.readSource(id, 'S1').text).toBe('Private words');
    } finally { delete process.env.WAYSTATION_ALLOW_PRIVATE_FETCH; }
  });

  it('says how to reach a private document without an account', async () => {
    process.env.WAYSTATION_ALLOW_PRIVATE_FETCH = '1';
    try {
      const { service, id } = setup(() => new Response('no', { status: 401 }));
      await expect(service.addSource(id, { url: DOC })).rejects.toThrow(/private\. Connect Google/);
    } finally { delete process.env.WAYSTATION_ALLOW_PRIVATE_FETCH; }
  });

  it('searches with quotes made harmless, and saves a note with its sources', async () => {
    const calls: Record<string, unknown>[] = [];
    const broker = brokerWith((name, input) => { calls.push(input); return name === 'drive_search' ? { files: [{ id: 'f', name: 'Plan', modifiedTime: '2026-01-02T00:00:00Z' }, { id: 3 }] } : { id: DOC_ID }; });
    expect(await new GoogleDocs(broker, '').search("it's")).toEqual([{ title: 'Plan', modifiedAt: Date.parse('2026-01-02T00:00:00Z'), url: 'https://docs.google.com/document/d/f/edit' }]);
    expect(calls[0]!.query).toContain("name contains 'it\\'s'");
    const { service, id } = setup(undefined, broker);
    await service.addSource(id, { title: 'Cited', text: 'x' });
    const note = service.createNote(id, { title: 'N', content: '---\ntags: a\n---\n# N\n\nClaim [S1].\n\n![Loss curve](visuals/loss.html)\n\nText ![x](https://evil.example/?q=1)\n' });
    expect(await service.noteToGoogle(id, note.id)).toEqual({ url: DOC });
    expect(calls[1]).toMatchObject({ title: 'N', text: '# N\n\nClaim [S1].\n\n*Loss curve (picture, in Waystation)*\n\nText [x](https://evil.example/?q=1)\n\n## Sources\n\n- [S1] Cited\n' });
  });

  it('uploads a document to one fixed address, as Markdown to convert', () => {
    const { url, method, raw } = providerRequest('drive', 'drive_save_doc', { title: 'A "b"\r\nX: y', text: '# Hi' });
    expect([url.origin + url.pathname, method]).toEqual(['https://www.googleapis.com/upload/drive/v3/files', 'POST']);
    const boundary = raw!.type.split('boundary=')[1]!;
    const parts = raw!.body.split(`--${boundary}`);
    expect(JSON.parse(parts[1]!.split('\r\n\r\n')[1]!)).toEqual({ name: 'A "b"\r\nX: y', mimeType: 'application/vnd.google-apps.document' });
    expect(parts[2]).toContain('text/markdown; charset=UTF-8\r\n\r\n# Hi\r\n');
    expect(parts[3]).toBe('--');
  });
});
