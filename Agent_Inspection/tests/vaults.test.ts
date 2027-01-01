import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, parse } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LibraryIndex, passagesFrom } from '../daemon/knowledge/libraryIndex.ts';
import { ObsidianApp } from '../daemon/knowledge/obsidianApp.ts';
import { KnowledgeService } from '../daemon/knowledge/service.ts';
import { Vaults } from '../daemon/knowledge/vaults.ts';
import { claudeHostTools, copilotHostTools } from '../daemon/managed/libraryTools.ts';
import { ProjectFiles } from '../daemon/research/projectFiles.ts';
import { researchViolation } from '../daemon/managed/researchGuard.ts';
import type { ResearchAccess } from '../daemon/managed/types.ts';
import { ResearchService } from '../daemon/research/service.ts';
import { TowerStore } from '../daemon/store/db.ts';
import type { Agent } from '../daemon/domain/types.ts';
import { splitWikilinks } from '../shared/vaults.ts';
import { makeAgent, tempDir } from './helpers.ts';

const PDF = Buffer.from('%PDF-1.4 fake');
const base64 = (text: string | Buffer) => Buffer.from(text).toString('base64');

function setup({ running = false, readPdf = async () => ({ text: '[page 1]\nIntroduction to gradients.\n[page 2]\nWarmup steps stabilise training.' }) } = {}) {
  const home = tempDir('vaults-');
  const configDir = join(home, 'obsidian-app');
  mkdirSync(configDir);
  const system = { configDir, isRunning: vi.fn(async () => running), open: vi.fn(async () => {}) };
  const store = new TowerStore(':memory:');
  const vaults = new Vaults({ store, index: new LibraryIndex(':memory:', readPdf), obsidian: new ObsidianApp(system), audit: vi.fn() });
  const list = () => JSON.parse(readFileSync(join(configDir, 'obsidian.json'), 'utf8')) as { vaults: Record<string, { path: string; open?: boolean }>; other?: unknown };
  return { home, store, vaults, system, list, saveList: (value: unknown) => writeFileSync(join(configDir, 'obsidian.json'), JSON.stringify(value)) };
}

function researchSetup() {
  const base = setup();
  const agents = new Map<string, Agent>();
  const launch = vi.fn((_request: Record<string, unknown>, id: string, _access: ResearchAccess) => { const agent = makeAgent({ id, status: 'busy', sessionId: 's' }); agents.set(id, agent); return agent; });
  const root = join(base.home, 'research');
  const research = new ResearchService({
    store: base.store, root, liveAgent: (id) => agents.get(id), savedAgent: (id) => agents.get(id), launch, instruct: async () => 'ok', setModel: async () => {}, stop: async () => {},
    vault: () => undefined, vaults: base.vaults, audit: vi.fn(),
  });
  const project = research.create({ title: 'Warmup: why?', question: '' });
  const vault = base.vaults.create({ parent: base.home, name: 'Library' });
  return { ...base, research, project, vault, launch, agents, dir: join(root, project.id) };
}

describe('vault registry', () => {
  it('makes a vault Obsidian can open, and never reuses a folder that holds something', () => {
    const { home, vaults } = setup();
    const vault = vaults.create({ parent: home, name: 'My: vault' });
    expect(readdirSync(join(home, 'My vault')).sort()).toEqual(['.obsidian', 'Home.md', 'Notes', 'Papers']);
    expect(vaults.registry.defaultId).toBe(vault.id);
    expect(() => vaults.create({ parent: home, name: 'My vault' })).toThrow(/already is a folder/);
    expect(() => vaults.create({ parent: 'relative', name: 'x' })).toThrow(/Choose the folder/);
    expect(() => vaults.create({ parent: home, name: '...' })).toThrow(/name/);
  });

  it('refuses a drive or the home folder, and connects a folder only once', () => {
    const { home, vaults } = setup();
    for (const path of [parse(home).root, homedir()]) expect(() => vaults.connect({ path }), path).toThrow(/only notes/);
    mkdirSync(join(home, 'v'));
    expect(vaults.connect({ path: join(home, 'v') }).id).toBe(vaults.connect({ path: join(home, 'v') }).id);
  });

  it('gives an agent its own vault, then its folder’s, then the default, and none when told so', () => {
    const { home, vaults } = setup();
    const [first, second, third] = ['a', 'b', 'c'].map((name) => vaults.create({ parent: home, name }));
    const chosen = (agentId: string, cwd: string) => vaults.registry.forAgent({ agentId, cwd })?.id;
    const project = join(home, 'code', 'app');
    vaults.assign({ folder: join(home, 'code'), vaultId: second!.id });
    vaults.assign({ agentId: 'x', vaultId: third!.id, label: 'Agent X' });
    vaults.assign({ agentId: 'y', vaultId: null });
    expect([chosen('x', project), chosen('y', project), chosen('z', project), chosen('z', `${join(home, 'code')}book`)]).toEqual([third!.id, undefined, second!.id, first!.id]);
    vaults.assign({ agentId: 'x' });
    expect(chosen('x', project)).toBe(second!.id);
    vaults.remove(second!.id);
    expect(chosen('x', project)).toBe(first!.id);
    expect(existsSync(join(home, 'b', 'Home.md'))).toBe(true);
  });

  it('refuses agents what the operator did not allow in that vault', () => {
    const { home, vaults } = setup();
    const vault = vaults.create({ parent: home, name: 'a' });
    expect(() => vaults.forAgent({}, true)).toThrow(/not allowed agents to write/);
    vaults.update(vault.id, { agentWrite: true });
    expect(vaults.forAgent({}, true).record.id).toBe(vault.id);
    vaults.update(vault.id, { agentRead: false });
    expect(() => vaults.forAgent({}, false)).toThrow(/not allowed agents to read/);
  });

  it('takes over the single vault of older settings', () => {
    const { home, store, vaults } = setup();
    mkdirSync(join(home, 'old'));
    store.saveRecord('knowledge_settings', { id: 'config', obsidian: { vaultPath: join(home, 'old'), writeFolder: 'Inbox', agentRead: true, agentWrite: true, exportReviews: false } });
    const service = new KnowledgeService({ store, vaults, notion: { operatorInvoke: async () => ({}), accountsFor: () => [] }, docs: { create: vi.fn(), update: vi.fn(), list: () => [] }, teams: { createTask: vi.fn() }, audit: vi.fn() });
    expect(service.settings().obsidian).toEqual({ vaultPath: join(home, 'old'), writeFolder: 'Inbox', agentRead: true, agentWrite: true, exportReviews: false });
    expect(vaults.registry.list()).toHaveLength(1);
    service.saveSettings({ obsidian: null });
    expect(service.settings().obsidian).toBeUndefined();
    expect(vaults.registry.list()).toHaveLength(1);
  });
});

describe('library index', () => {
  it('cuts text at headings and pages, and long paragraphs at sentences', () => {
    const passages = passagesFrom(`[page 3]\n# Method\n${'A sentence of words. '.repeat(120)}\n\n\`\`\`\n# not a heading\n\`\`\`\n## Results\nGood.`);
    expect(passages.every((part) => part.page === 3 && part.text.length <= 1100)).toBe(true);
    expect(passages.at(-1)).toMatchObject({ heading: 'Results' });
    expect(passages[0]!.text).toMatch(/words\.$/);
  });

  it('ranks the passage that covers the question first and follows changes on disk', async () => {
    const { home, vaults } = setup();
    const { id } = vaults.create({ parent: home, name: 'v' });
    const root = join(home, 'v');
    writeFileSync(join(root, 'Notes', 'Optimisers.md'), '# Optimisers\nLearning rate schedules help.\n\n## Warmup\nTraining with a learning rate warmup avoids early divergence.');
    writeFileSync(join(root, 'Notes', 'Garden.md'), 'Learning to garden at a slow rate.');
    writeFileSync(join(root, '.obsidian', 'secret.md'), 'warmup secret');
    const hits = await vaults.search(id, 'How does learning rate warmup help trained models?');
    expect(hits[0]).toMatchObject({ path: 'Notes/Optimisers.md', heading: 'Warmup' });
    expect(JSON.stringify(hits)).not.toContain('secret');
    writeFileSync(join(root, 'Notes', 'Garden.md'), 'Nothing here now.');
    vaults.index.touch(`vault:${id}`);
    expect((await vaults.search(id, 'garden slow')).map((hit) => hit.text)).toEqual(['Nothing here now.']);
    expect(await vaults.search(id, '"AND ( NEAR* OR')).toEqual([]);
    await expect(vaults.search(id, '  ')).rejects.toThrow(/Enter something/);
  });

  it('finds a paper by name at once and by its pages once it was read', async () => {
    const { home, vaults } = setup();
    const { id } = vaults.create({ parent: home, name: 'v' });
    expect(vaults.add(id, { name: 'Schedules.pdf', data: base64(PDF) })).toEqual({ path: 'Papers/Schedules.pdf' });
    expect((await vaults.search(id, 'schedules'))[0]).toMatchObject({ path: 'Papers/Schedules.pdf' });
    await vaults.index.settled();
    expect((await vaults.search(id, 'stabilise training'))[0]).toMatchObject({ page: 2, text: 'Warmup steps stabilise training.' });
    expect((await vaults.read(id, 'Schedules.pdf', 2)).text).toBe('[page 2]\nWarmup steps stabilise training.');
    expect((await vaults.view()).vaults[0]).toMatchObject({ papers: 1, pending: 0 });
  });

  it('marks a paper that cannot be read instead of trying forever', async () => {
    const { home, vaults } = setup({ readPdf: async () => { throw new Error('broken'); } });
    const { id } = vaults.create({ parent: home, name: 'v' });
    vaults.add(id, { name: 'Bad.pdf', data: base64(PDF) });
    await vaults.files(id);
    await vaults.index.settled();
    await expect(vaults.read(id, 'Bad.pdf')).rejects.toThrow(/no readable text/);
  });

  it('keeps its contents between starts', async () => {
    const dir = tempDir('index-');
    const folder = join(dir, 'notes');
    mkdirSync(folder);
    writeFileSync(join(folder, 'A.md'), 'persistent words');
    const first = new LibraryIndex(join(dir, 'index.db'));
    await first.sync({ scope: 'vault:1', root: folder });
    first.close();
    const second = new LibraryIndex(join(dir, 'index.db'));
    expect(second.counts('vault:1')).toMatchObject({ notes: 1 });
    expect(await second.search([{ scope: 'vault:1', root: folder }], 'persist')).toHaveLength(1);
    second.forget('vault:1');
    expect(second.files('vault:1')).toEqual([]);
    second.close();
  });
});

describe('files and moving', () => {
  it('adds notes and papers without overwriting, and refuses other files', () => {
    const { home, vaults } = setup();
    const { id } = vaults.create({ parent: home, name: 'v' });
    expect(vaults.add(id, { name: 'a.txt', data: base64('one') }).path).toBe('Notes/a.md');
    expect(vaults.add(id, { name: 'a.md', data: base64('two') }).path).toBe('Notes/a 2.md');
    expect(vaults.add(id, { name: 'x.md', data: base64('three'), folder: 'Deep/er' }).path).toBe('Deep/er/x.md');
    expect(() => vaults.add(id, { name: 'run.exe', data: base64('MZ') })).toThrow(/Add a PDF/);
    expect(() => vaults.add(id, { name: 'x.md', data: base64('x'), folder: '../out' })).toThrow(/folder/);
    expect(() => vaults.add(id, { name: 'x.md', data: base64('x'), folder: '.obsidian' })).toThrow(/folder/);
  });

  it('moves a file to a folder and to another vault', async () => {
    const { home, vaults } = setup();
    const [a, b] = ['a', 'b'].map((name) => vaults.create({ parent: home, name }));
    vaults.add(a!.id, { name: 'n.md', data: base64('mine') });
    vaults.add(b!.id, { name: 'n.md', data: base64('theirs') });
    expect(await vaults.moveFile(a!.id, { path: 'Notes/n.md', vaultId: b!.id, folder: 'Notes' })).toEqual({ path: 'Notes/n 2.md', vaultId: b!.id });
    expect(existsSync(join(home, 'a', 'Notes', 'n.md'))).toBe(false);
    expect(readFileSync(join(home, 'b', 'Notes', 'n.md'), 'utf8')).toBe('theirs');
    expect(await vaults.moveFile(b!.id, { path: 'Notes/n 2.md', folder: '' })).toMatchObject({ path: 'n 2.md' });
    await expect(vaults.moveFile(b!.id, { path: '../a/Home.md', folder: '' })).rejects.toThrow(/cannot leave/);
  });

  it('moves a whole vault and keeps Obsidian’s list in step', async () => {
    const { home, vaults, saveList, list } = setup();
    const { id, path } = vaults.create({ parent: home, name: 'v' });
    saveList({ vaults: { abc: { path, ts: 1 } }, other: 'kept' });
    mkdirSync(join(home, 'new'));
    await expect(vaults.move(id, { parent: path })).rejects.toThrow(/into itself/);
    await expect(vaults.move(id, { parent: home })).rejects.toThrow(/already in that folder/);
    const { record } = await vaults.move(id, { parent: join(home, 'new') });
    expect(existsSync(join(record.path, 'Home.md'))).toBe(true);
    expect(existsSync(path)).toBe(false);
    expect(list()).toEqual({ vaults: { abc: { path: record.path, ts: 1 } }, other: 'kept' });
    expect(await vaults.files(id)).toHaveLength(1);
  });

  it('does not move a vault that is open in Obsidian', async () => {
    const { home, vaults, saveList } = setup({ running: true });
    const { id, path } = vaults.create({ parent: home, name: 'v' });
    saveList({ vaults: { abc: { path, open: true } } });
    mkdirSync(join(home, 'new'));
    await expect(vaults.move(id, { parent: join(home, 'new') })).rejects.toThrow(/open in Obsidian/);
  });

  it('says where a missing vault was and accepts its new place', async () => {
    const { home, vaults } = setup();
    const { id } = vaults.create({ parent: home, name: 'v' });
    vaults.registry.relocate(id, join(home, 'gone'));
    expect((await vaults.view()).vaults[0]).toMatchObject({ missing: true });
    expect(() => vaults.vault(id)).toThrow(/is not at/);
    await vaults.locate(id, { path: join(home, 'v') });
    expect(vaults.vault(id).root).toBe(join(home, 'v'));
  });
});

describe('opening in Obsidian', () => {
  it('adds an unknown vault to Obsidian’s list only while Obsidian is closed', async () => {
    const closed = setup();
    const vault = closed.vaults.create({ parent: closed.home, name: 'v' });
    expect(await closed.vaults.openInObsidian(vault.id, { file: 'Home.md' })).toEqual({ added: true });
    const [id] = Object.keys(closed.list().vaults);
    expect(closed.system.open).toHaveBeenCalledWith(`obsidian://open?vault=${id}&file=Home.md`);

    const running = setup({ running: true });
    const other = running.vaults.create({ parent: running.home, name: 'v' });
    expect(await running.vaults.openInObsidian(other.id, {})).toEqual({ added: false });
    expect(running.system.open).toHaveBeenCalledWith(other.path);
  });

  it('leaves an unreadable list alone', async () => {
    const { home, vaults, system } = setup();
    writeFileSync(join(system.configDir, 'obsidian.json'), '{broken');
    const vault = vaults.create({ parent: home, name: 'v' });
    await expect(vaults.openInObsidian(vault.id, {})).rejects.toThrow(/could not be read/);
    expect(readFileSync(join(system.configDir, 'obsidian.json'), 'utf8')).toBe('{broken');
  });
});

describe('a research project in a vault', () => {
  it('moves its notes there and back, and leaves them when the project is deleted', async () => {
    const { research, project, vault, home, dir } = researchSetup();
    research.createNote(project.id, { title: 'Plan', content: '# Plan\ntext' });
    const linked = await research.setVault(project.id, vault.id);
    const folder = join(home, 'Library', 'Research', 'Warmup why');
    expect(linked.vaultFolder).toBe('Research/Warmup why');
    expect(readdirSync(folder)).toEqual(['Plan.md']);
    expect(lstatSync(join(dir, 'notes')).isSymbolicLink()).toBe(true);
    expect(research.note(project.id, 'Plan').content).toBe('# Plan\ntext');
    await research.setVault(project.id, null);
    expect(existsSync(folder)).toBe(false);
    expect(readdirSync(join(dir, 'notes'))).toEqual(['Plan.md']);
    await research.setVault(project.id, vault.id);
    await research.remove(project.id);
    expect(existsSync(dir)).toBe(false);
    expect(readdirSync(folder)).toEqual(['Plan.md']);
  });

  it('moves notes between vaults, and vaults with their projects', async () => {
    const { research, project, vault, vaults, home } = researchSetup();
    const other = vaults.create({ parent: home, name: 'Other' });
    research.createNote(project.id, { title: 'Plan', content: 'text' });
    await research.setVault(project.id, vault.id);
    await research.setVault(project.id, other.id);
    expect(existsSync(join(home, 'Library', 'Research', 'Warmup why'))).toBe(false);
    expect(() => vaults.remove(other.id)).toThrow(/keeps its notes/);
    mkdirSync(join(home, 'elsewhere'));
    await vaults.move(other.id, { parent: join(home, 'elsewhere') });
    expect(research.note(project.id, 'Plan').content).toBe('text');
  });

  it('explains a missing vault and can start again without it', async () => {
    const { research, project, vault, vaults, home } = researchSetup();
    await research.setVault(project.id, vault.id);
    vaults.registry.relocate(vault.id, join(home, 'gone'));
    expect(research.snapshot(project.id)).toMatchObject({ notes: [], vaultProblem: expect.stringMatching(/is not at/) });
    // Sources do not depend on the vault.
    const source = await research.addSource(project.id, { title: 'Kept', text: 'Readable without the vault' });
    expect(research.readSource(project.id, source.id).text).toContain('Readable');
    research.renameSource(project.id, source.id, 'Renamed');
    expect(research.removeSource(project.id, source.id).sources).toEqual([]);
    await research.setVault(project.id, null);
    expect(research.snapshot(project.id).vaultProblem).toBeUndefined();
    expect(research.createNote(project.id, { title: 'New' }).id).toBe('New');
  });

  it('leaves the notes where they are when the vault cannot be linked to', async () => {
    const { research, project, vault, home } = researchSetup();
    research.createNote(project.id, { title: 'Plan', content: 'text' });
    const check = vi.spyOn(ProjectFiles.prototype, 'checkLink').mockImplementation(() => { throw new Error('network share'); });
    try { await expect(research.setVault(project.id, vault.id)).rejects.toThrow(/cannot link to/); }
    finally { check.mockRestore(); }
    expect(research.note(project.id, 'Plan').content).toBe('text');
    expect(research.snapshot(project.id).project.vaultId).toBeUndefined();
    expect(existsSync(join(home, 'Library', 'Research', 'Warmup why'))).toBe(false);
  });

  it('copies a source to the vault once and takes a vault file as a source', async () => {
    const { research, project, vault, vaults } = researchSetup();
    await research.setVault(project.id, vault.id);
    const source = await research.addSource(project.id, { title: 'On "warmup"', text: 'body' });
    expect(research.saveSourceToVault(project.id, source.id).vaultPath).toBe('Papers/On warmup.md');
    expect((await vaults.read(vault.id, 'On warmup')).text).toContain('title: "On \\"warmup\\""');
    expect(() => research.saveSourceToVault(project.id, source.id)).toThrow(/already in a vault/);
    vaults.add(vault.id, { name: 'Idea.md', data: base64('# Idea\nwords') });
    expect(await research.addSource(project.id, { vaultFile: { vaultId: vault.id, path: 'Idea' } })).toMatchObject({ id: 'S2', vaultPath: 'Notes/Idea.md' });
    await expect(research.addSource(project.id, { vaultFile: { vaultId: vault.id, path: 'Notes/Idea.md' } })).rejects.toThrow(/already here as S2/);
  });

  it('gives its agent search over sources, notes and vault, and nothing the operator closed', async () => {
    const { research, project, vault, vaults, launch } = researchSetup();
    await research.addSource(project.id, { title: 'Paper', text: '[page 4]\nWarmup avoids divergence early in training.' });
    vaults.add(vault.id, { name: 'Diary.md', data: base64('Warmup of my muscles before training.') });
    await research.setVault(project.id, vault.id);
    research.createNote(project.id, { title: 'Findings', content: 'Warmup finding from training.' });
    await research.ask(project.id, { text: 'Why does warmup help training?', vendor: 'claude' });
    const [request, , access] = launch.mock.calls[0]!;
    expect(request.prompt).toMatch(/\[S1 p\.4\] Paper\nWarmup avoids/);
    const [search, read] = access.tools;
    const found = await search!.run({ query: 'warmup training' });
    for (const label of ['[S1 p.4]', '[[Findings]]', '[[Diary]]']) expect(found).toContain(label);
    expect(await read!.run({ path: 'S1', page: 4 })).toContain('divergence');
    expect(await read!.run({ path: '[[Diary]]' })).toContain('muscles');
    vaults.update(vault.id, { agentRead: false });
    expect(await search!.run({ query: 'warmup training' })).not.toContain('Diary');
    await expect(read!.run({ path: 'Diary' })).rejects.toThrow(/not allowed/);
    expect((await research.searchLibrary(project.id, 'muscl')).map((hit) => hit.in)).toEqual(['vault']);
  });

  it('lets the agent reach the linked notes folder and nothing around it', async () => {
    const { research, project, vault, home, dir } = researchSetup();
    await research.setVault(project.id, vault.id);
    const notes = join(home, 'Library', 'Research', 'Warmup why');
    expect(researchViolation('Write', { file_path: 'notes/a.md' }, dir, { notesRoot: notes })).toBeUndefined();
    expect(researchViolation('Read', { file_path: 'notes/a.md' }, dir, { notesRoot: notes })).toBeUndefined();
    expect(researchViolation('Read', { file_path: 'notes/a.md' }, dir)).toBeTruthy();
    for (const path of [join(home, 'Library', 'Home.md'), join(notes, '..', 'other.md'), `${notes}2/a.md`]) expect(researchViolation('Read', { file_path: path }, dir, { notesRoot: notes }), path).toBeTruthy();
    expect(researchViolation('Write', { file_path: 'notes/deep/a.md' }, dir, { notesRoot: notes })).toBeTruthy();
    expect(researchViolation('mcp__library__library_search', { query: 'x' }, dir)).toBeUndefined();
    expect(researchViolation('mcp__other__library_search', { query: 'x' }, dir)).toBeTruthy();
  });

  it('does not change vaults while its agent works', async () => {
    const { research, project, vault, vaults, home } = researchSetup();
    await research.setVault(project.id, vault.id);
    await research.ask(project.id, { text: 'Go', vendor: 'claude' });
    await expect(research.setVault(project.id, null)).rejects.toThrow(/still working/);
    mkdirSync(join(home, 'new'));
    await expect(vaults.move(vault.id, { parent: join(home, 'new') })).rejects.toThrow(/agent is working/);
  });
});

describe('tools inside Waystation', () => {
  const tools = [{ name: 'library_search', description: 'd', parameters: { query: { type: 'string', description: 'q' }, limit: { type: 'number', description: 'l', isOptional: true } }, run: async ({ query }: Record<string, unknown>) => { if (!query) throw new Error('Say what.'); return `found ${String(query)}`; } }] as const;

  it('offers them to both kinds of agent, and reports errors as text', async () => {
    expect(claudeHostTools(tools).library).toMatchObject({ type: 'sdk', name: 'library' });
    expect(claudeHostTools([])).toEqual({});
    const [tool] = copilotHostTools(tools);
    expect(tool!.parameters).toMatchObject({ required: ['query'] });
    expect(await tool!.handler!({ query: 'x' }, {} as never)).toBe('found x');
    expect(await tool!.handler!({}, {} as never)).toBe('Say what.');
  });
});

describe('links between notes', () => {
  it('reads names, pages and shown text', () => {
    expect(splitWikilinks('See [[Papers/Attention.pdf#page=4]] and [[Plan#Goals|the plan]], not [[]] or [x].')).toEqual([
      { text: 'See ' }, { text: 'Attention.pdf', target: 'Papers/Attention.pdf', page: 4 }, { text: ' and ' }, { text: 'the plan', target: 'Plan' }, { text: ', not [[]] or [x].' },
    ]);
  });
});
