import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TowerStore } from '../daemon/store/db.ts';
import { Vault } from '../daemon/knowledge/vault.ts';
import { blocksToMarkdown, doneProperty, pageTitle, textToBlocks } from '../daemon/knowledge/notionBlocks.ts';
import { KnowledgeService, notionIdFrom, type KnowledgeDeps } from '../daemon/knowledge/service.ts';
import { reviewMarkdown } from '../daemon/knowledge/reviewNote.ts';
import { NOTION_VERSION, providerRequest } from '../daemon/connectors/providers.ts';
import type { ReviewRecord } from '../daemon/review/service.ts';

function makeVault(): string {
  const root = mkdtempSync(join(tmpdir(), 'vault-'));
  mkdirSync(join(root, '.obsidian'));
  mkdirSync(join(root, 'Projects'));
  writeFileSync(join(root, '.obsidian', 'secret.md'), 'hidden config #waystation');
  writeFileSync(join(root, 'Projects', 'Waystation.md'), '---\ntags: [agents, review]\n---\n# Waystation\nLinks to [[Roadmap]] and [[Ideas|my ideas]].\n- [ ] Ship review gate\n- [x] Done thing\n');
  writeFileSync(join(root, 'Roadmap.md'), 'Q1 plan. #planning\nSee [[Waystation]].\n');
  return root;
}

const PAGE_ID = '0123456789abcdef0123456789abcdef';

describe('Obsidian vault', () => {
  it('lists notes but never dot-folders', () => {
    expect(new Vault(makeVault(), 'Waystation').listNotes().sort()).toEqual(['Projects/Waystation.md', 'Roadmap.md']);
  });

  it('reads notes with tags and links, finds backlinks, and refuses paths outside the vault', () => {
    const vault = new Vault(makeVault(), 'Waystation');
    expect(vault.read('Projects/Waystation')).toMatchObject({ title: 'Waystation', tags: expect.arrayContaining(['agents', 'review']), links: ['Roadmap', 'Ideas'] });
    expect(vault.backlinks('Roadmap').map((note) => note.path)).toEqual(['Projects/Waystation.md']);
    expect(() => vault.read('../outside')).toThrow(/cannot leave/);
    expect(() => vault.read('.obsidian/secret')).toThrow(/cannot leave/);
    expect(() => vault.read('C:\\Windows\\win.ini')).toThrow();
  });

  it('creates notes only inside the write folder and never overwrites', () => {
    const root = makeVault();
    const vault = new Vault(root, 'Waystation');
    expect(vault.create('Run: summary', 'one')).toEqual({ path: 'Waystation/Run summary.md' });
    expect(vault.create('Run: summary', 'two')).toEqual({ path: 'Waystation/Run summary 2.md' });
    expect(readFileSync(join(root, 'Waystation', 'Run summary.md'), 'utf8')).toBe('one');
    expect(() => vault.create('../../escape', 'x')).toThrow(/title/);
    expect(vault.create('a/../../b', 'x').path).toBe('Waystation/a .. .. b.md');
  });

  it('refuses to write through a write folder that is a junction or symlink out of the vault', () => {
    const root = makeVault();
    const elsewhere = mkdtempSync(join(tmpdir(), 'outside-'));
    symlinkSync(elsewhere, join(root, 'Waystation'), 'junction');
    expect(() => new Vault(root, 'Waystation').create('Escape', 'x')).toThrow(/outside the vault/);
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(() => new Vault(root, 'Waystation').read('Waystation/anything')).toThrow(/outside the vault/);
    expect(() => new Vault(root, 'Other').read('OBSIDI~1/secret')).toThrow(/cannot leave/);
  });

  it('lists checklist tasks and ticks one by its text', () => {
    const root = makeVault();
    const vault = new Vault(root, 'Waystation');
    expect(vault.tasks('Projects/Waystation.md')).toEqual([{ line: 6, text: 'Ship review gate', done: false }, { line: 7, text: 'Done thing', done: true }]);
    expect(vault.completeTask('Projects/Waystation.md', 'Ship review gate')).toBe(true);
    expect(readFileSync(join(root, 'Projects', 'Waystation.md'), 'utf8')).toContain('- [x] Ship review gate');
    expect(vault.completeTask('Projects/Waystation.md', 'Ship review gate')).toBe(false);
  });
});

describe('Notion conversion and requests', () => {
  it('turns text into blocks and blocks back into Markdown', () => {
    const blocks = textToBlocks('# Title\n- item\n- [x] done\n1. first\n> quote\n---\n```ts\nconst a = 1\n```\nplain');
    expect(blocks.map((block) => block.type)).toEqual(['heading_1', 'bulleted_list_item', 'to_do', 'numbered_list_item', 'quote', 'divider', 'code', 'paragraph']);
    const asRead = { results: blocks.map((block) => {
      const body = block[block.type] as { rich_text?: { text: { content: string } }[] };
      return { ...block, [block.type]: { ...body, rich_text: body.rich_text?.map((part) => ({ plain_text: part.text.content })) } };
    }) };
    expect(blocksToMarkdown(asRead)).toBe('# Title\n\n- item\n\n- [x] done\n\n1. first\n\n> quote\n\n---\n\n```ts\nconst a = 1\n```\n\nplain');
    expect(textToBlocks(Array.from({ length: 150 }, (_, i) => `line ${i}`).join('\n'))).toHaveLength(100);
  });

  it('reads titles and completion properties of database rows', () => {
    const row = { properties: { Name: { type: 'title', title: [{ plain_text: 'Fix login' }] }, Status: { type: 'status', status: { name: 'Done' } } } };
    expect(pageTitle(row)).toBe('Fix login');
    expect(doneProperty(row)).toEqual({ name: 'Status', kind: 'status', done: true });
    expect(doneProperty({ properties: { Done: { type: 'checkbox', checkbox: false } } })).toEqual({ name: 'Done', kind: 'checkbox', done: false });
  });

  it('sends fixed Notion endpoints with the version header', () => {
    const search = providerRequest('notion', 'notion_search', { query: 'plan', limit: 5 });
    expect(search).toMatchObject({ method: 'POST', body: { query: 'plan', page_size: 5 }, headers: { 'Notion-Version': NOTION_VERSION } });
    expect(search.url.href).toBe('https://api.notion.com/v1/search');
    expect(providerRequest('notion', 'notion_append', { pageId: '01234567-89ab-cdef-0123-456789abcdef', text: 'hi' }).url.href).toBe(`https://api.notion.com/v1/blocks/${PAGE_ID}/children`);
    expect(providerRequest('notion', 'notion_mark_done', { pageId: PAGE_ID, property: 'Status', kind: 'status' }).body).toEqual({ properties: { Status: { status: { name: 'Done' } } } });
  });

  it('accepts Notion links and ids, and rejects anything else', () => {
    expect(notionIdFrom(`https://www.notion.so/team/My-Page-${PAGE_ID}?pvs=4`)).toBe(PAGE_ID);
    expect(notionIdFrom('01234567-89ab-cdef-0123-456789abcdef')).toBe(PAGE_ID);
    expect(() => notionIdFrom('https://example.com/page')).toThrow(/Notion page/);
  });
});

const record: ReviewRecord = {
  agentName: 'Bolt', vendor: 'claude', project: 'demo', approvedAt: Date.UTC(2026, 10, 25, 12), scopeLabel: 'Since last review',
  prompt: 'Fix expiry', summary: 'Fixed it', files: [{ path: 'src/a.ts', status: 'modified', additions: 3, deletions: 1, flags: ['auth'] }],
  checks: [{ command: 'npm test', outcome: 'passed' }], comments: [{ path: 'src/a.ts', line: 4, body: 'Keep the throw' }], evidence: [],
};

interface Fakes {
  readonly deps: KnowledgeDeps;
  readonly docs: Map<string, { id: string; title: string; content: string }>;
  readonly calls: { tool: string; input: Record<string, unknown> }[];
  readonly tasks: { teamId: string; title: string }[];
}

function fakes(responses: Record<string, unknown> = {}): Fakes {
  const docs = new Map<string, { id: string; title: string; content: string }>();
  const calls: { tool: string; input: Record<string, unknown> }[] = [];
  const tasks: { teamId: string; title: string }[] = [];
  const deps: KnowledgeDeps = {
    store: new TowerStore(':memory:'),
    notion: {
      operatorInvoke: async (_account, tool, input) => { calls.push({ tool, input }); return responses[tool] ?? {}; },
      accountsFor: () => [{ id: 'acct', project: 'p', provider: 'notion', label: 'Notion', tools: [], status: 'connected', createdAt: 1 }],
    },
    docs: {
      create: (raw) => { const body = raw as { title: string; content: string }; const doc = { id: `doc_${docs.size}`, ...body }; docs.set(doc.id, doc); return doc; },
      update: (id, raw) => { const current = docs.get(id); if (!current) throw new Error('missing doc'); const doc = { ...current, ...(raw as object) }; docs.set(id, doc); return doc; },
      list: () => [...docs.values()],
    },
    teams: { createTask: (teamId, raw) => { tasks.push({ teamId, title: (raw as { title: string }).title }); return { id: `T${tasks.length}` }; } },
    audit: () => undefined,
  };
  return { deps, docs, calls, tasks };
}

describe('knowledge service', () => {
  it('exports an approved review to the vault and to Notion', async () => {
    const root = makeVault();
    const f = fakes();
    const service = new KnowledgeService(f.deps);
    service.saveSettings({ obsidian: { vaultPath: root }, notion: { accountId: 'acct', exportReviews: true, reviewsParentPageId: PAGE_ID } });
    const results = await service.exportReview(record);
    expect(results).toEqual(['Saved to Obsidian: Waystation/Reviews/2026-11-25 Bolt review.md', 'Saved to Notion.']);
    expect(readFileSync(join(root, 'Waystation', 'Reviews', '2026-11-25 Bolt review.md'), 'utf8')).toBe(reviewMarkdown(record));
    expect(f.calls[0]).toMatchObject({ tool: 'notion_create_page', input: { parentPageId: PAGE_ID, title: '2026-11-25 Bolt review' } });
    expect(() => service.saveSettings({ notion: { accountId: 'missing' } })).toThrow(/connected Notion account/);
  });

  it('keeps vault-linked docs current and refuses agent writes unless allowed', async () => {
    const root = makeVault();
    const f = fakes();
    const service = new KnowledgeService(f.deps);
    service.saveSettings({ obsidian: { vaultPath: root } });
    const doc = await service.linkDoc({ source: 'obsidian', ref: 'Roadmap' });
    expect(f.docs.get(doc.id)?.content).toContain('Q1 plan');
    writeFileSync(join(root, 'Roadmap.md'), 'Q2 plan.');
    service.refreshVaultDocSync(doc.id);
    expect(f.docs.get(doc.id)?.content).toBe('Q2 plan.');
    expect((await service.vaults.search(service.vaults.registry.defaultId!, '#planning'))[0]).toMatchObject({ path: 'Roadmap.md' });
    expect(service.agentVault(false).root).toBe(service.settings().obsidian?.vaultPath);
    expect(() => service.agentVault(true)).toThrow(/not allowed agents to write/);
  });

  it('imports open tasks into a team board once and ticks them at the source when done', async () => {
    const root = makeVault();
    const row = { id: PAGE_ID, properties: { Name: { type: 'title', title: [{ plain_text: 'Write docs' }] }, Done: { type: 'checkbox', checkbox: false } } };
    const f = fakes({ notion_query_database: { results: [row] } });
    const service = new KnowledgeService(f.deps);
    service.saveSettings({ obsidian: { vaultPath: root }, notion: { accountId: 'acct' } });
    expect(await service.importTasks({ teamId: 'team1', source: 'obsidian', ref: 'Projects/Waystation.md' })).toEqual({ imported: 1, skipped: 0 });
    expect(await service.importTasks({ teamId: 'team1', source: 'obsidian', ref: 'Projects/Waystation.md' })).toEqual({ imported: 0, skipped: 1 });
    expect(await service.importTasks({ teamId: 'team1', source: 'notion', ref: PAGE_ID })).toEqual({ imported: 1, skipped: 0 });
    expect(f.tasks.map((task) => task.title)).toEqual(['Ship review gate', 'Write docs']);

    await service.syncDone([{ id: 'team1', tasks: [{ id: 'T1', status: 'done' }, { id: 'T2', status: 'done' }] }]);
    expect(readFileSync(join(root, 'Projects', 'Waystation.md'), 'utf8')).toContain('- [x] Ship review gate');
    expect(f.calls.at(-1)).toEqual({ tool: 'notion_mark_done', input: { pageId: PAGE_ID, property: 'Done', kind: 'checkbox', value: 'Done' } });
  });
});
