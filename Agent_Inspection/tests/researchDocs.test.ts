import { describe, expect, it, vi } from 'vitest';
import type { Agent } from '../daemon/domain/types.ts';
import type { ConnectorBroker } from '../daemon/connectors/broker.ts';
import { providerRequest } from '../daemon/connectors/providers.ts';
import { LibraryIndex } from '../daemon/knowledge/libraryIndex.ts';
import { Vaults } from '../daemon/knowledge/vaults.ts';
import { researchViolation } from '../daemon/managed/researchGuard.ts';
import type { ResearchAccess } from '../daemon/managed/types.ts';
import { changesOf } from '../daemon/research/docEdits.ts';
import { changeRequests, docBlocks, docWords, paragraphRequests, pictureAddress, type RawDocument } from '../daemon/research/docModel.ts';
import { GoogleDocs } from '../daemon/research/googleDocs.ts';
import { ResearchService } from '../daemon/research/service.ts';
import { TowerStore } from '../daemon/store/db.ts';
import { hiddenIn, smallestChange } from '../shared/googleDoc.ts';
import { CONNECTOR_PROVIDERS } from '../shared/connectors.ts';
import { researchBlocks } from '../shared/researchText.ts';
import { FakeGoogleDoc } from './fakeGoogleDoc.ts';
import { makeAgent, tempDir } from './helpers.ts';

const DOC = 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit';
const SAMPLE = ['# Intro', 'The rate is low. The rate is flat.', '- first', '- second', 'End'];

async function setup(doc = FakeGoogleDoc.of(...SAMPLE), send?: () => Promise<Response>) {
  const agents = new Map<string, Agent>();
  const accesses: ResearchAccess[] = [];
  const prompts: string[] = [];
  const store = new TowerStore(':memory:');
  const audit = vi.fn();
  const service = new ResearchService({
    store, root: tempDir('research-docs-'), connectors: doc.broker, vault: () => undefined, audit, send: send as typeof fetch | undefined,
    vaults: new Vaults({ store, index: new LibraryIndex(':memory:'), audit: () => {} }),
    liveAgent: (id) => agents.get(id), savedAgent: (id) => agents.get(id),
    launch: (request, id, access) => { prompts.push(String(request.prompt)); accesses.push(access); const agent = makeAgent({ id, status: 'idle', sessionId: 's' }); agents.set(id, agent); return agent; },
    instruct: async (_id, text) => { prompts.push(text); }, setModel: async () => {}, stop: async () => {},
  });
  const { id } = service.create({ title: 'Rates' });
  await service.ask(id, { text: `Look at ${DOC}?usp=sharing.` });
  const tool = (name: string, args: Record<string, unknown>) => accesses[0]!.tools.find((item) => item.name === name)!.run(args);
  const suggest = (...changes: unknown[]) => tool('google_doc_edit', { source: 'S1', summary: 'Fix it', changes: JSON.stringify(changes) });
  return { service, id, doc, prompts, tool, suggest, audit, edits: () => service.snapshot(id).project.docEdits ?? [] };
}

const applied = (doc: FakeGoogleDoc, ...changes: { find: string; replace: string }[]): string[] => { doc.edit(changeRequests(docWords(doc.raw() as RawDocument), changes)); return doc.lines; };

describe('changing the words of a document', () => {
  it('finds the smallest change, without splitting a character', () => {
    expect(smallestChange('The cat sat', 'The dog sat')).toEqual({ from: 4, removed: 'cat', added: 'dog' });
    expect(smallestChange('aa', 'aaa')).toEqual({ from: 2, removed: '', added: 'a' });
    expect(smallestChange('😀', '😁')).toEqual({ from: 0, removed: '😀', added: '😁' });
  });

  it('applies several changes at once, in any order', () => {
    expect(applied(FakeGoogleDoc.of(...SAMPLE), { find: 'rate is low', replace: 'rate is very low' }, { find: 'End', replace: 'Finish' }, { find: 'Intro', replace: 'Introduction' }))
      .toEqual(['HEADING_1 Introduction', 'The rate is very low. The rate is flat.', '- first', '- second', 'Finish']);
  });

  it('adds paragraphs with headings and bullets, and does not spread a heading', () => {
    expect(applied(FakeGoogleDoc.of(...SAMPLE), { find: 'Intro', replace: 'Intro\nA new line' }, { find: 'second', replace: 'second\nthird' }, { find: '', replace: '## More\n- a\n- b\nPlain' }))
      .toEqual(['HEADING_1 Intro', 'A new line', 'The rate is low. The rate is flat.', '- first', '- second', '- third', 'End', 'HEADING_2 More', '- a', '- b', 'Plain']);
  });

  it('adds before a paragraph, fills an empty document and deletes a paragraph', () => {
    expect(applied(FakeGoogleDoc.of('# Intro', 'End'), { find: 'End', replace: '## Method\nEnd' })).toEqual(['HEADING_1 Intro', 'HEADING_2 Method', 'End']);
    expect(applied(FakeGoogleDoc.of(''), { find: '', replace: '# Title' })).toEqual(['HEADING_1 Title']);
    expect(applied(FakeGoogleDoc.of('One', 'Two', 'Three'), { find: 'Two\n', replace: '' })).toEqual(['One', 'Three']);
  });

  it('never mixes new lines up with a line that starts alike', () => {
    expect(applied(FakeGoogleDoc.of('# Introduction', 'End'), { find: 'Introduction', replace: 'In short, it works.\nIntroduction' })).toEqual(['In short, it works.', 'HEADING_1 Introduction', 'End']);
    expect(applied(FakeGoogleDoc.of('Intro'), { find: 'Intro', replace: '- In a list\nIntro' })).toEqual(['- In a list', 'Intro']);
    expect(applied(FakeGoogleDoc.of(...SAMPLE), { find: 'second', replace: 'second thing\nthird' })).toEqual(['HEADING_1 Intro', 'The rate is low. The rate is flat.', '- first', '- second thing', '- third', 'End']);
  });

  it('turns a whole paragraph into a heading or bullet', () => {
    expect(applied(FakeGoogleDoc.of('Old title', 'End'), { find: 'Old title', replace: '# New title' })).toEqual(['HEADING_1 New title', 'End']);
    expect(applied(FakeGoogleDoc.of('Summary', 'End'), { find: 'Summary', replace: '## Summary\nbody' })).toEqual(['HEADING_2 Summary', 'body', 'End']);
    expect(applied(FakeGoogleDoc.of('One'), { find: 'One', replace: '- One' })).toEqual(['- One']);
  });

  it('ends a list where the new text does', () => {
    expect(applied(FakeGoogleDoc.of('- a'), { find: '', replace: '## Conclusion\nWe should ship.' })).toEqual(['- a', 'HEADING_2 Conclusion', 'We should ship.']);
    expect(applied(FakeGoogleDoc.of('- a'), { find: '', replace: 'Plain' })).toEqual(['- a', 'Plain']);
  });

  it('removes lines without the last line break, which Google keeps', () => {
    expect(applied(FakeGoogleDoc.of('# One', 'Two', 'End'), { find: 'End\n', replace: '' })).toEqual(['HEADING_1 One', 'Two']);
    expect(applied(FakeGoogleDoc.of('# One', 'End'), { find: 'End\n', replace: '' })).toEqual(['HEADING_1 One']);
    expect(applied(FakeGoogleDoc.of('# One', 'Two', 'Three'), { find: 'One\nTwo', replace: 'One' })).toEqual(['HEADING_1 One', 'Three']);
    expect(applied(FakeGoogleDoc.of('xa', 'by', 'End'), { find: 'a\nb', replace: '' })).toEqual(['xy', 'End']);
    expect(applied(FakeGoogleDoc.of('a', 'b', 'c', 'd'), { find: 'a\nb\nc', replace: 'A' })).toEqual(['A', 'd']);
  });

  it('ends with the same text as a plain replacement, whatever the change', () => {
    const pool = ['', 'In', 'Intro', 'a', 'aa', 'b a', 'end'];
    let seed = 7;
    const next = (max: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % max; };
    const some = (min: number) => Array.from({ length: min + next(4) }, () => pool[next(pool.length)]!);
    let count = 0;
    for (let i = 0; i < 4000; i += 1) {
      const before = some(1).join('\n');
      const from = next(before.length + 1);
      const find = before.slice(from, from + 1 + next(8));
      const replace = some(0).join('\n');
      if (!find || find === replace || `${before}\n`.indexOf(find) !== `${before}\n`.lastIndexOf(find)) continue;
      const doc = FakeGoogleDoc.of(...before.split('\n'));
      doc.edit(changeRequests(docWords(doc.raw() as RawDocument), [{ find, replace }]));
      count += 1;
      expect(doc.paras.map((para) => para.text).join('\n'), JSON.stringify({ before, find, replace })).toBe(before.replace(find, () => replace));
    }
    expect(count).toBeGreaterThan(1000);
  });

  it('leaves out what was only suggested in Google Docs', () => {
    const element = (startIndex: number, content: string, mark = {}) => ({ startIndex, endIndex: startIndex + content.length, textRun: { content, ...mark } });
    const document: RawDocument = { body: { content: [{ startIndex: 1, endIndex: 15, paragraph: { elements: [element(1, 'low', { suggestedDeletionIds: ['s'] }), element(4, 'high', { suggestedInsertionIds: ['s'] }), element(8, ' rates\n')] } }] } };
    const [block] = docBlocks(document);
    expect(block).toMatchObject({ runs: [{ text: 'low' }, { text: ' rates' }] });
    expect(block).not.toHaveProperty('text');
    expect(() => changeRequests(docWords(document), [{ find: 'high', replace: 'x' }])).toThrow(/not in the document/);
  });

  it('keeps a marker that is typed in the middle of a paragraph', () => {
    expect(applied(FakeGoogleDoc.of('a b'), { find: 'a b', replace: 'a # b' })).toEqual(['a # b']);
  });

  it('refuses words that are missing, not unique or changed twice', () => {
    const words = docWords(FakeGoogleDoc.of(...SAMPLE).raw() as RawDocument);
    expect(() => changeRequests(words, [{ find: 'nowhere', replace: 'x' }])).toThrow(/not in the document/);
    expect(() => changeRequests(words, [{ find: 'The rate', replace: 'x' }])).toThrow(/more than once/);
    expect(() => changeRequests(words, [{ find: 'rate is low', replace: 'x' }, { find: 'is low. The', replace: 'y' }])).toThrow(/same words/);
  });

  it('does not reach across table cells or objects', () => {
    const cell = (startIndex: number, content: string) => ({ startIndex, endIndex: startIndex + content.length, paragraph: { elements: [{ startIndex, endIndex: startIndex + content.length, textRun: { content } }] } });
    const document: RawDocument = { body: { content: [
      { startIndex: 1, endIndex: 20, table: { tableRows: [{ tableCells: [{ content: [cell(4, 'one\n')] }, { content: [cell(9, 'two\n')] }] }] } },
      { startIndex: 20, endIndex: 25, paragraph: { elements: [{ startIndex: 20, endIndex: 22, textRun: { content: 'a ' } }, { startIndex: 22, endIndex: 23, inlineObjectElement: { inlineObjectId: 'pic' } }, { startIndex: 23, endIndex: 25, textRun: { content: 'b\n' } }] } },
    ] } };
    const words = docWords(document);
    expect(changeRequests(words, [{ find: 'two', replace: '2' }])[0]).toEqual({ insertText: { location: { index: 12 }, text: '2' } });
    expect(changeRequests(words, [{ find: 'one\ntwo', replace: 'one\n2' }])[0]).toEqual({ insertText: { location: { index: 12 }, text: '2' } });
    expect(() => changeRequests(words, [{ find: 'one\ntwo', replace: 'x' }])).toThrow(/table cells/);
    expect(() => changeRequests(words, [{ find: 'a \uFFFCb', replace: 'x' }])).toThrow(/pictures/);
    const [table, line] = docBlocks(document);
    expect(table).toMatchObject({ kind: 'table', rows: [[[{ text: 'one' }], [{ text: 'two' }]]] });
    expect(line).toMatchObject({ runs: [{ text: 'a ' }, { image: 'pic' }, { text: 'b' }] });
    expect(line).not.toHaveProperty('text');
  });

  it('types over one paragraph only while it still says the same', () => {
    const doc = FakeGoogleDoc.of(...SAMPLE);
    const words = docWords(doc.raw() as RawDocument);
    expect(() => paragraphRequests(words, 1, 'Other', 'x')).toThrow(/meantime/);
    doc.edit(paragraphRequests(words, 1, 'Intro', 'Opening'));
    expect(doc.lines[0]).toBe('HEADING_1 Opening');
  });

  it('reads the list of changes strictly', () => {
    expect(changesOf('[{"find":"a\\r\\nb","replace":""}]')).toEqual([{ find: 'a\nb', replace: '' }]);
    for (const bad of ['{', '[]', '{}', '[null]', '[{"find":1,"replace":"x"}]', '[{"replace":" "}]', JSON.stringify([{ find: 'a', replace: 'x'.repeat(40_000) }])]) expect(() => changesOf(bad), bad.slice(0, 30)).toThrow();
  });
});

describe('what the operator is asked to approve', () => {
  it('refuses text that would not be seen', () => {
    for (const bad of ['a\u{E0041}b', 'a\u202Eb', 'a\u0001', 'a\u200Bb', 'a\uFE0Fb', 'a\u3164b', 'a\u200Db', `a${'\n'.repeat(5)}b`, `a\n \n \n \nb`, `a${' '.repeat(40)}b`]) {
      expect(hiddenIn(bad), JSON.stringify(bad)).toBeDefined();
      expect(() => changesOf(JSON.stringify([{ find: 'x', replace: bad }]))).toThrow(/characters|blank/);
    }
    for (const good of ['Plain\n\nnew', 'Ünï 中文', '👩‍💻 ❤️ 👍🏽', 'می‌خواهم', 'क्‍ष']) expect(hiddenIn(good), good).toBeUndefined();
  });

  it('shows the words around a change, and does not apply it once they changed', async () => {
    const { service, id, doc, suggest, edits } = await setup(FakeGoogleDoc.of('We do not agree to pay 30 days late.'));
    await suggest({ find: '30', replace: '80' });
    expect(edits()[0]!.changes).toEqual([{ find: '30', replace: '80', before: 'We do not agree to pay ', after: ' days late.\n' }]);
    doc.paras[0]!.text = 'We agree to pay 30 days late.';
    await expect(service.docs.decide(id, 'E1', true)).rejects.toThrow(/in the meantime/);
    expect(doc.lines).toEqual(['We agree to pay 30 days late.']);
  });

  it('uses one account, and the one connected for Research first', () => {
    const account = (id: string, label: string, createdAt: number, tools: string[]) => ({ id, project: '', provider: 'drive', label, tools, status: 'connected', createdAt });
    const google = (...accounts: unknown[]) => new GoogleDocs({ accountsFor: () => accounts } as unknown as ConnectorBroker, '').state('');
    const all = ['drive_export', 'drive_doc_read', 'drive_doc_edit'];
    expect(google(account('work', 'Client', 9, all), account('mine', 'Google Docs for Research', 1, ['drive_export']))).toMatchObject({ account: { id: 'mine' }, canEdit: false });
    expect(google(account('work', 'Client', 9, all))).toMatchObject({ account: { id: 'work' }, canEdit: true });
  });

  it('keeps the document tools away from agents under App access', () => {
    const drive = CONNECTOR_PROVIDERS.find((item) => item.id === 'drive')!;
    expect(drive.tools.filter((item) => item.operatorOnly).map((item) => item.name)).toEqual(['drive_doc_read', 'drive_doc_edit']);
  });
});

describe('showing a document', () => {
  it('numbers lists, and keeps only safe links', () => {
    const para = (content: string, nestingLevel?: number, url?: string) => ({ startIndex: 1, endIndex: 2, paragraph: { elements: [{ textRun: { content, textStyle: url ? { link: { url } } : {} } }], ...(nestingLevel === undefined ? {} : { bullet: { listId: 'L', nestingLevel } }) } });
    const blocks = docBlocks({ lists: { L: { listProperties: { nestingLevels: [{ glyphType: 'DECIMAL' }, { glyphType: 'ALPHA' }] } } }, body: { content: [para('a\n', 0), para('b\n', 1), para('c\n', 1), para('d\n', 0), para('e\n', 1), para('x', undefined, 'javascript:alert(1)'), para('y', undefined, 'https://a.example')] } });
    expect(blocks.slice(0, 5).map((block) => block.kind === 'paragraph' && block.list?.marker)).toEqual(['1.', '1.', '2.', '2.', '1.']);
    expect(blocks[5]).toMatchObject({ runs: [{ text: 'x' }] });
    expect(JSON.stringify(blocks[5])).not.toContain('javascript');
    expect(blocks[6]).toMatchObject({ runs: [{ link: 'https://a.example' }] });
  });

  it("asks only Google's picture servers", () => {
    const at = (contentUri: string): RawDocument => ({ inlineObjects: { k: { inlineObjectProperties: { embeddedObject: { imageProperties: { contentUri } } } } } });
    expect(pictureAddress(at('https://lh3.googleusercontent.com/x'), 'k')).toBe('https://lh3.googleusercontent.com/x');
    for (const bad of ['http://lh3.googleusercontent.com/x', 'https://evil.example/googleusercontent.com', 'https://googleusercontent.com.evil.example/', 'nope']) expect(pictureAddress(at(bad), 'k'), bad).toBeUndefined();
    expect(pictureAddress(at('https://lh3.googleusercontent.com/x'), 'constructor')).toBeUndefined();
  });

  it('is asked for with one line in a reply', () => {
    expect(researchBlocks('Here:\n\n![Plan](google/S1)\n')).toMatchObject([{ kind: 'text' }, { kind: 'document', source: 'S1' }]);
    expect(researchBlocks('![Plan](google/W1)')[0]!.kind).toBe('text');
  });

  it('uses fixed addresses, and never overwrites a newer version', () => {
    expect(providerRequest('drive', 'drive_doc_read', { documentId: 'a/../b' }).url.href).toBe('https://docs.googleapis.com/v1/documents/a%2F..%2Fb');
    expect(providerRequest('drive', 'drive_doc_edit', { documentId: 'd', revisionId: 'r', requests: [] })).toMatchObject({ method: 'POST', body: { writeControl: { requiredRevisionId: 'r' } } });
  });
});

describe('documents in the conversation', () => {
  it('makes a linked document a source, once, but not one in a quoted passage', async () => {
    const { service, id, prompts } = await setup();
    expect(service.snapshot(id).project.sources).toMatchObject([{ id: 'S1', title: 'Plan', googleDoc: true }]);
    expect(prompts[0]).toContain('Selected sources: S1');
    await service.ask(id, { text: `Again ${DOC}\n> https://docs.google.com/document/d/zzzzzzzzzzzzzzzzzzzzzzzzz/edit` });
    expect(service.snapshot(id).project.sources).toHaveLength(1);
  });

  it('takes an empty document, and still asks when one cannot be opened', async () => {
    const { service, id } = await setup(FakeGoogleDoc.of(''));
    expect(service.snapshot(id).project.sources).toMatchObject([{ id: 'S1', chars: 0 }]);
    const closed = FakeGoogleDoc.of('x');
    Object.defineProperty(closed, 'broker', { value: { accountsFor: () => [] } });
    process.env.WAYSTATION_ALLOW_PRIVATE_FETCH = '1';
    try {
      const { prompts, service: other, id: otherId } = await setup(closed, async () => new Response('no', { status: 401 }));
      expect(other.snapshot(otherId).project.sources).toEqual([]);
      expect(prompts[0]).toMatch(/could not open.*private/);
    } finally { delete process.env.WAYSTATION_ALLOW_PRIVATE_FETCH; }
  });

  it('changes nothing until the operator applies, then updates the copy that is searched', async () => {
    const { service, id, doc, tool, suggest, edits, prompts } = await setup();
    expect(await tool('google_doc_read', { source: 'S1' })).toContain('The rate is low');
    expect(await suggest({ find: 'rate is low', replace: 'rate is high' })).toContain('NOT changed');
    expect(doc.calls).not.toContain('drive_doc_edit');
    expect(service.snapshot(id).messages.at(-1)).toMatchObject({ docEdit: 'E1', text: 'Fix it' });
    expect(await service.docs.decide(id, 'E1', true)).toMatchObject({ status: 'applied' });
    expect(doc.lines[1]).toBe('The rate is high. The rate is flat.');
    expect(service.readSource(id, 'S1').text).toContain('rate is high');
    await expect(service.docs.decide(id, 'E1', true)).rejects.toThrow(/already/);
    await suggest({ find: 'End', replace: 'x' });
    await service.docs.decide(id, 'E2', false);
    expect(doc.lines.at(-1)).toBe('End');
    await service.ask(id, { text: 'And now?' });
    expect(prompts.at(-1)).toContain('E1 (S1) applied, E2 (S1) discarded');
    expect(edits().map((edit) => edit.status)).toEqual(['applied', 'discarded']);
  });

  it('applies a change once, also when it is clicked twice', async () => {
    const { service, id, doc, suggest } = await setup();
    await suggest({ find: '', replace: 'Once' });
    const results = await Promise.allSettled([service.docs.decide(id, 'E1', true), service.docs.decide(id, 'E1', true)]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(doc.lines.filter((line) => line === 'Once')).toHaveLength(1);
    expect(service.snapshot(id).project.docEdits![0]!.status).toBe('applied');
  });

  it('does not apply a change that is discarded while the document is being read', async () => {
    const { service, id, doc, suggest, edits } = await setup();
    await suggest({ find: '', replace: 'Late' });
    const applying = service.docs.decide(id, 'E1', true);
    await service.docs.decide(id, 'E1', false);
    await expect(applying).rejects.toThrow(/already handled/);
    expect(edits()[0]!.status).toBe('discarded');
    expect(doc.lines).not.toContain('Late');
  });

  it('can be retried when the words are gone, and is closed when Google refused the change', async () => {
    const { service, id, doc, suggest, edits } = await setup();
    await suggest({ find: 'End', replace: 'Finish' });
    doc.paras.at(-1)!.text = 'Other';
    await expect(service.docs.decide(id, 'E1', true)).rejects.toThrow(/not in the document/);
    expect(edits()[0]!.status).toBe('pending');
    doc.paras.at(-1)!.text = 'End';
    doc.refusal = 'Service returned HTTP 403.';
    await expect(service.docs.decide(id, 'E1', true)).rejects.toThrow(/Google Docs API/);
    expect(edits()[0]).toMatchObject({ status: 'failed', problem: expect.stringContaining('Google Docs API') });
  });

  it('tells the agent at once when a change cannot work', async () => {
    const { suggest, tool, edits } = await setup();
    await expect(suggest({ find: 'nowhere', replace: 'x' })).rejects.toThrow(/not in the document/);
    await expect(suggest({ find: 'End', replace: 'End' })).rejects.toThrow(/changes nothing/);
    await expect(tool('google_doc_edit', { source: 'S9', summary: '', changes: '[{"find":"","replace":"x"}]' })).rejects.toThrow(/not in this project/);
    expect(edits()).toEqual([]);
  });

  it('lets the operator type in the document', async () => {
    const { service, id, doc } = await setup();
    const view = await service.docs.view(id, 'S1');
    expect(view).toMatchObject({ title: 'Plan', canEdit: true });
    const last = view.blocks!.at(-1)!;
    await service.docs.type(id, 'S1', { start: last.start, before: 'End', after: 'The end' });
    expect(doc.lines.at(-1)).toBe('The end');
    await expect(service.docs.type(id, 'S1', { start: last.start, before: 'End', after: 'x' })).rejects.toThrow(/meantime/);
    await expect(service.docs.type(id, 'S1', { start: '1', before: 'End', after: 'x' })).rejects.toThrow(/not complete/);
  });

  it('only shows a document the account may not change, and says what an old sign-in lacks', async () => {
    const { service, id, doc, suggest } = await setup();
    doc.mayEdit = false;
    expect(await service.docs.view(id, 'S1')).toMatchObject({ canEdit: false, problem: expect.stringContaining('not change it') });
    await expect(suggest({ find: 'End', replace: 'x' })).rejects.toThrow(/not change it/);
    doc.tools = ['drive_search', 'drive_metadata', 'drive_export', 'drive_save_doc'];
    expect(service.google.state('http://localhost/').canEdit).toBe(false);
    await expect(service.docs.decide(id, 'E1', true)).rejects.toThrow(/no longer kept/);
  });

  it('drops waiting changes with the conversation', async () => {
    const { service, id, suggest, edits } = await setup();
    await suggest({ find: 'End', replace: 'x' });
    await service.newChat(id);
    expect(edits()[0]!.status).toBe('discarded');
  });

  it('opens only Google Docs that are sources of the project', async () => {
    const { service, id, tool } = await setup();
    await service.addSource(id, { title: 'Text', text: 'x' });
    await expect(tool('google_doc_read', { source: 'S2' })).rejects.toThrow(/Only a Google Doc/);
    expect(researchViolation('mcp__library__google_doc_edit', {}, '.')).toBeUndefined();
    expect(researchViolation('google_doc_delete', {}, '.')).toMatch(/not available/);
  });
});
