import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Agent } from '../daemon/domain/types.ts';
import { htmlToText, pdfToText } from '../daemon/research/extract.ts';
import { download, parseArxivFeed, sourceUrl } from '../daemon/research/fetchSource.ts';
import { ResearchService, type ResearchHost } from '../daemon/research/service.ts';
import { SessionHistory } from '../daemon/sessions/history.ts';
import { TowerStore } from '../daemon/store/db.ts';
import { Tower } from '../daemon/tower.ts';
import { linksIn, retitleNote, splitCitations, splitPages } from '../shared/research.ts';
import { makeAgent, tempDir } from './helpers.ts';

describe('renaming a note', () => {
  it('changes the opening heading and nothing else', () => {
    expect(retitleNote('# Old\n\nText\n\n# Later\n', ' New  $& name\n')).toBe('# New $& name\n\nText\n\n# Later\n');
    expect(retitleNote('\n## Old\r\ntext', 'New')).toBe('\n## New\r\ntext');
  });

  it('adds a heading to a note that starts with text, and ignores an empty title', () => {
    expect(retitleNote('Text\n\n## Part\n', 'New')).toBe('# New\n\nText\n\n## Part\n');
    expect(retitleNote('---\ntags: a\n---\nText', 'New')).toBe('---\ntags: a\n---\n# New\n\nText');
    expect(retitleNote('---\ntags: a\n---\n\n# Old\n', 'New')).toBe('---\ntags: a\n---\n\n# New\n');
    expect(retitleNote('# Old', 'a *b* c')).toBe('# a \\*b\\* c');
    expect(retitleNote('', 'New')).toBe('# New\n\n');
    expect(retitleNote('# Old\n', '  ')).toBe('# Old\n');
  });
});

/** A small valid PDF with one line of text per page. */
function makePdf(pages: readonly string[]): Buffer {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...pages.flatMap((text, i) => {
      const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
      return [`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${5 + i * 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`, `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`];
    })];
  let out = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => { const at = out.length; out += `${i + 1} 0 obj\n${object}\nendobj\n`; return at; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

const FEED = `<feed><entry><id>http://arxiv.org/abs/1706.03762v7</id><published>2017-06-12T17:57:34Z</published><title>Attention Is
  All You Need</title><summary>Sequence &amp; attention.</summary><author><name>A One</name></author><author><name>B Two</name></author></entry></feed>`;

/** Public IP literals keep the address check off the network. */
const PAGE = 'https://93.184.216.34/page';

function setup(send?: typeof fetch) {
  const root = tempDir('research-');
  const agents = new Map<string, Agent>();
  const host = {
    store: new TowerStore(':memory:'), root, send,
    liveAgent: (id: string) => agents.get(id), savedAgent: (id: string) => agents.get(id),
    launch: vi.fn((_request: Record<string, unknown>, id: string) => { const agent = makeAgent({ id, status: 'busy', sessionId: 'session-1' }); agents.set(id, agent); return agent; }),
    instruct: vi.fn(async () => 'Sent.'), setModel: vi.fn(async () => {}), stop: vi.fn(async (id: string) => { agents.set(id, { ...agents.get(id)!, status: 'stopped' }); }),
    vault: vi.fn((): ReturnType<ResearchHost['vault']> => undefined), audit: vi.fn(),
  };
  const service = new ResearchService(host);
  const project = service.create({ title: 'Attention', question: 'What limits context length?' });
  const status = (value: Agent['status']) => { for (const [id, agent] of agents) agents.set(id, { ...agent, status: value }); };
  return { service, host, id: project.id, dir: join(root, project.id), agents, status };
}

describe('citations and links', () => {
  it('finds sources and pages in text', () => {
    expect(splitCitations('A [S1 p.4] and [S12], not [S] or [x].')).toEqual([
      { text: 'A ' }, { text: '[S1 p.4]', source: 'S1', page: 4 }, { text: ' and ' }, { text: '[S12]', source: 'S12' }, { text: ', not [S] or [x].' },
    ]);
    expect(splitCitations('[S2 pp. 3–5]')[0]).toMatchObject({ source: 'S2', page: 3 });
  });

  it('collects each link once, without the punctuation after it', () => {
    expect(linksIn('See https://a.org/x. Also [b](https://b.org/y) and **https://a.org/x**')).toEqual(['https://a.org/x', 'https://b.org/y']);
  });

  it('splits a source at its page marks', () => {
    expect(splitPages('[page 1]\none\n\n[page 2]\n')).toEqual([{ page: 1, text: 'one' }, { page: 2, text: '' }]);
    expect(splitPages('plain')).toEqual([{ text: 'plain' }]);
  });
});

describe('reading sources', () => {
  it('keeps the readable part of a page', () => {
    const { text, title } = htmlToText('<html><head><title>A &amp; B</title><style>x{}</style></head><body><nav>Menu</nav><main><h2>Results</h2><p>Up <b>5%</b>&nbsp;now</p><ul><li>one</li></ul><script>alert(1)</script></main></body></html>');
    expect(title).toBe('A & B');
    expect(text).toBe('## Results\n\nUp 5% now\n\n- one');
  });

  it('stays fast on hostile markup', () => {
    const started = Date.now();
    htmlToText('<script '.repeat(200_000));
    htmlToText('<h1>'.repeat(200_000));
    htmlToText('< <!-- <title'.repeat(200_000));
    htmlToText('<nav>'.repeat(200_000));
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('reads a PDF page by page', async () => {
    const result = await pdfToText(makePdf(['Hello page one', 'Second page text']));
    expect(result.pages).toBe(2);
    expect(splitPages(result.text)).toEqual([{ page: 1, text: 'Hello page one' }, { page: 2, text: 'Second page text' }]);
    await expect(pdfToText(Buffer.from('%PDF-1.4 broken'))).rejects.toThrow(/could not be read/);
  });

  it('understands arXiv ids, DOIs and links, and refuses the rest', () => {
    expect(sourceUrl('1706.03762')).toBe('https://arxiv.org/pdf/1706.03762');
    expect(sourceUrl('https://arxiv.org/abs/1706.03762v7')).toBe('https://arxiv.org/pdf/1706.03762v7');
    expect(sourceUrl('doi:10.1000/xyz')).toBe('https://doi.org/10.1000/xyz');
    expect(sourceUrl('https://a.org/x#part')).toBe('https://a.org/x');
    for (const bad of ['file:///c:/x', 'hello', 'https://user:pw@a.org', undefined]) expect(() => sourceUrl(bad)).toThrow();
  });

  it('reads arXiv results', () => {
    expect(parseArxivFeed(FEED)).toEqual([{ title: 'Attention Is All You Need', authors: 'A One, B Two', year: '2017', abstract: 'Sequence & attention.', url: 'https://arxiv.org/abs/1706.03762v7' }]);
  });

  it('refuses a redirect into this machine or network', async () => {
    const send = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:4317/api/state' } }));
    await expect(download(PAGE, send)).rejects.toThrow(/loopback/);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('stops a download that is too large', async () => {
    await expect(download(PAGE, async () => new Response('x'.repeat(3000)), 1024)).rejects.toThrow(/larger/);
  });
});

describe('research projects', () => {
  it('adds a web page, a PDF and text, and lists them for the agent', async () => {
    const { service, id, dir } = setup(async () => new Response('<title>Page</title><p>Body</p>', { headers: { 'content-type': 'text/html' } }));
    await service.addSource(id, { url: PAGE });
    const pdf = await service.addSource(id, { file: { name: 'My paper.pdf', data: makePdf(['Hello']).toString('base64') } });
    await service.addSource(id, { title: 'Interview', text: 'They said yes.' });
    expect(pdf).toMatchObject({ id: 'S2', kind: 'pdf', title: 'My paper', pages: 1 });
    expect(service.readSource(id, 'S1').text).toBe('Body');
    expect(Buffer.from(service.readPdf(id, 'S2').data, 'base64').toString('latin1')).toContain('%PDF');
    expect(readFileSync(join(dir, 'SOURCES.md'), 'utf8')).toMatch(/What limits context length\?[\s\S]*S1: Page[\s\S]*S2: My paper[\s\S]*S3: Interview/);
  });

  it('refuses the same link twice and never reuses a source id', async () => {
    const { service, id, dir } = setup(async () => new Response('text', { headers: { 'content-type': 'text/plain' } }));
    await service.addSource(id, { url: PAGE });
    await expect(service.addSource(id, { url: `${PAGE}#top` })).rejects.toThrow(/already here as S1/);
    service.removeSource(id, 'S1');
    expect(existsSync(join(dir, 'sources', 'S1.md'))).toBe(false);
    expect((await service.addSource(id, { url: PAGE })).id).toBe('S2');
  });

  it('gives sources added at the same time different ids', async () => {
    const { service, id } = setup(async () => new Response('text', { headers: { 'content-type': 'text/plain' } }));
    const added = await Promise.all([1, 2, 3].map((n) => service.addSource(id, { url: `${PAGE}/${n}` })));
    expect(new Set(added.map((source) => source.id)).size).toBe(3);
    expect(service.snapshot(id).project.sources).toHaveLength(3);
  });

  it('still adds an arXiv paper with its details', async () => {
    const send = vi.fn(async (url: unknown) => new Response(String(url).includes('/api/query') ? FEED : new Uint8Array(makePdf(['Hello']))));
    process.env.WAYSTATION_ALLOW_PRIVATE_FETCH = '1';
    try {
      const { service, id } = setup(send as typeof fetch);
      expect(await service.addSource(id, { url: '1706.03762' })).toMatchObject({ title: 'Attention Is All You Need', year: '2017', url: 'https://arxiv.org/abs/1706.03762' });
    } finally { delete process.env.WAYSTATION_ALLOW_PRIVATE_FETCH; }
  });

  it('will not save over a note the agent changed meanwhile', () => {
    const { service, id, dir } = setup();
    const note = service.createNote(id, { title: 'Ideas: a/b?' });
    expect(note.id).toBe('Ideas a b');
    expect(service.createNote(id, { title: 'Ideas: a/b?' }).id).toBe('Ideas a b 2');
    const saved = service.saveNote(id, note.id, { content: '# Mine\n\nHello', revision: note.revision });
    expect(saved).toMatchObject({ title: 'Mine', excerpt: 'Hello' });
    writeFileSync(join(dir, 'notes', `${note.id}.md`), '# Agent version');
    expect(() => service.saveNote(id, note.id, { content: 'lost update', revision: saved.revision })).toThrow(/changed since/);
    expect(service.note(id, note.id).content).toBe('# Agent version');
  });

  it('describes a note by its text, not by its properties or a callout mark', () => {
    const { service, id } = setup();
    service.createNote(id, { title: 'Paper', content: '---\ntags: [a]\n---\n\n# Paper\n\n> [!info] Source\n> [S1] by someone\n\nBody\n' });
    expect(service.snapshot(id).notes[0]).toMatchObject({ title: 'Paper', excerpt: '[S1] by someone' });
  });

  it('refuses note names that are paths', () => {
    const { service, id } = setup();
    for (const name of ['../SOURCES', '..\\chat', '.hidden', 'a:b', 'con', 'x. ', '']) expect(() => service.note(id, name), name).toThrow(/not valid/);
  });

  it('copies a note to the vault with the sources it cites', async () => {
    const { service, host, id } = setup();
    await service.addSource(id, { title: 'Cited', text: 'x' });
    await service.addSource(id, { title: 'Unused', text: 'y' });
    const note = service.createNote(id, { title: 'N', content: '# N\n\nClaim [S1].' });
    expect(() => service.exportNote(id, note.id)).toThrow(/Obsidian/);
    const create = vi.fn(() => ({ path: 'Waystation/Research/N.md' }));
    host.vault.mockReturnValue({ create });
    service.exportNote(id, note.id);
    expect(create).toHaveBeenCalledWith('N', expect.stringMatching(/Claim \[S1\][\s\S]*- \[S1\] Cited\n$/), 'Research');
  });
});

describe('the research conversation', () => {
  it('starts a limited agent in the project folder and files its replies', async () => {
    const { service, host, id, dir } = setup();
    await service.addSource(id, { title: 'T', text: 'x' });
    await service.ask(id, { text: 'Why?', vendor: 'copilot', sourceIds: ['S1', 'S99'] });
    const [request, agentId] = host.launch.mock.calls[0]!;
    expect(request).toMatchObject({ vendor: 'copilot', cwd: dir, toolPolicy: 'research' });
    expect(request.prompt).toMatch(/Research question: What limits[\s\S]*Selected sources: S1\n[\s\S]*Why\?/);
    service.observe({ agentId, ts: 2, kind: 'assistant', summary: 'Because [S1].' });
    service.observe({ agentId: 'someone-else', ts: 3, kind: 'assistant', summary: 'Not mine' });
    const { messages, agent } = service.snapshot(id);
    expect(messages.map((message) => [message.role, message.text])).toEqual([['you', 'Why?'], ['agent', 'Because [S1].']]);
    expect(agent).toMatchObject({ id: agentId, vendor: 'copilot', status: 'busy' });
  });

  it('continues with the same agent, and resumes its session after it stopped', async () => {
    const { service, host, id, status } = setup();
    await service.ask(id, { text: 'One' });
    await expect(service.ask(id, { text: 'Two' })).rejects.toThrow(/still working/);
    status('idle');
    await service.ask(id, { text: 'Two' });
    expect(host.instruct).toHaveBeenCalledTimes(1);
    status('stopped');
    await service.ask(id, { text: 'Three', vendor: 'copilot' });
    expect(host.launch.mock.calls[1]![0]).toMatchObject({ vendor: 'claude', resumeSessionId: 'session-1', fork: false, toolPolicy: 'research' });
    expect(host.launch.mock.calls[1]![1]).toBe(host.launch.mock.calls[0]![1]);
  });

  it('changes model during a conversation and keeps it when the session resumes', async () => {
    const { service, host, id, status } = setup();
    await service.ask(id, { text: 'One', model: 'model-a' });
    const agentId = host.launch.mock.calls[0]![1];
    status('idle');
    await service.ask(id, { text: 'Two' });
    await service.ask(id, { text: 'Three' });
    expect(host.setModel).not.toHaveBeenCalled();
    await service.ask(id, { text: 'Four', model: 'model-b' });
    expect(host.setModel).toHaveBeenCalledExactlyOnceWith(agentId, 'model-b');
    expect(host.setModel.mock.invocationCallOrder[0]).toBeLessThan(host.instruct.mock.invocationCallOrder[2]!);
    status('stopped');
    await service.ask(id, { text: 'Five' });
    expect(host.launch.mock.calls[1]![0]).toMatchObject({ model: 'model-b', resumeSessionId: 'session-1', toolPolicy: 'research' });
    status('stopped');
    await service.ask(id, { text: 'Six', model: 'model-c' });
    expect(host.launch.mock.calls[2]![0]).toMatchObject({ model: 'model-c', resumeSessionId: 'session-1' });
  });

  it('resumes on a model chosen outside the Research tab', async () => {
    const { service, host, id, agents } = setup();
    await service.ask(id, { text: 'One', model: 'model-a' });
    for (const [key, agent] of agents) agents.set(key, { ...agent, status: 'stopped', model: 'model-z' });
    await service.ask(id, { text: 'Two' });
    expect(host.launch.mock.calls[1]![0]).toMatchObject({ model: 'model-z' });
  });

  it('serves only visuals from the project\'s own folder', async () => {
    const { service, id, dir } = setup();
    await service.ask(id, { text: 'Draw it' });
    writeFileSync(join(dir, 'visuals', 'loss-curve.html'), '<svg></svg>');
    expect(service.visual(id, 'loss-curve')).toBe('<svg></svg>');
    for (const name of ['missing', '../SOURCES', '..\\chat', 'con', '']) expect(() => service.visual(id, name), name).toThrow(/not in this project/);
    writeFileSync(join(dir, 'visuals', 'huge.html'), 'x'.repeat(1024 * 1024 + 1));
    expect(() => service.visual(id, 'huge')).toThrow(/too large/);
  });

  it('sends nothing when the model is invalid or cannot be switched', async () => {
    const { service, host, id, status } = setup();
    await service.ask(id, { text: 'One', model: 'model-a' });
    status('idle');
    await expect(service.ask(id, { text: 'Two', model: '--bad' })).rejects.toThrow(/invalid/);
    host.setModel.mockRejectedValueOnce(new Error('No such model'));
    await expect(service.ask(id, { text: 'Two', model: 'model-b' })).rejects.toThrow(/No such model/);
    expect(host.instruct).not.toHaveBeenCalled();
    expect(service.snapshot(id).project.model).toBe('model-a');
  });

  it('starts over on request, keeping sources and notes', async () => {
    const { service, host, id } = setup();
    service.createNote(id, { title: 'Keep' });
    await service.ask(id, { text: 'One' });
    await service.newChat(id);
    expect(host.stop).toHaveBeenCalledTimes(1);
    expect(service.snapshot(id)).toMatchObject({ messages: [], agent: undefined, notes: [{ id: 'Keep' }] });
  });

  it('checks tasks and agents before starting', async () => {
    const { service, host, id } = setup();
    await service.addSource(id, { title: 'T', text: 'x' });
    await expect(service.ask(id, { task: 'compare', sourceIds: ['S1'] })).rejects.toThrow(/at least 2/);
    await expect(service.ask(id, { text: 'x', vendor: 'codex' })).rejects.toThrow(/Claude or Copilot/);
    await expect(service.ask(id, {})).rejects.toThrow(/question/);
    expect(host.launch).not.toHaveBeenCalled();
    await service.ask(id, { task: 'deep-dive', sourceIds: ['S1'] });
    expect(service.snapshot(id).messages[0]!.text).toBe('Deep dive: S1');
  });

  it('deletes the folder and stops the agent with the project', async () => {
    const { service, host, id, dir } = setup();
    await service.ask(id, { text: 'One' });
    await service.remove(id);
    expect(host.stop).toHaveBeenCalled();
    expect(existsSync(dir)).toBe(false);
    expect(service.list()).toEqual([]);
  });
});

describe('leaving the research limits', () => {
  it('refuses unrestricted launches in a project, delegation and terminal handoff', async () => {
    const researchRoot = tempDir('research-root-');
    const tower = new Tower(':memory:', { researchRoot });
    try {
      const project = tower.research.create({ title: 'T' });
      const cwd = join(researchRoot, project.id);
      expect(() => tower.launch({ vendor: 'claude', cwd, prompt: 'x' })).toThrow(/Research tab/);
      tower.registry.upsert('test', makeAgent({ id: 'claude:r', cwd, status: 'idle' }));
      await expect(tower.delegate('claude:r', { prompt: 'x' })).rejects.toThrow(/enforced tool restrictions/);
      expect(() => tower.openCli('claude:r')).toThrow(/enforced tool restrictions/);
      expect(() => tower.openCliInConsole('claude:r')).toThrow(/enforced tool restrictions/);
    } finally { await tower.shutdown(); }
  });
});

describe('session history', () => {
  it('remembers an agent\'s tool limits, so resuming cannot lift them', () => {
    const history = new SessionHistory(new TowerStore(':memory:'));
    const agent = makeAgent({ id: 'managed:1', tier: 'A' });
    history.remember(agent);
    history.rememberLaunch(agent.id, { vendor: 'claude', cwd: 'C:\\x', prompt: 'p', toolPolicy: 'research' });
    expect(history.get(agent.id)?.launch?.toolPolicy).toBe('research');
  });
});
