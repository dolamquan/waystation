import type { ConnectorBroker } from '../daemon/connectors/broker.ts';
import { validateJson } from '../daemon/architecture/resources.ts';
import { CONNECTOR_PROVIDERS } from '../shared/connectors.ts';
import { LibraryInputError } from '../daemon/library/types.ts';

interface Para { text: string; style: string; bullet: boolean }
type Request = Record<string, any>;

/** A Google Doc of plain paragraphs that carries out Waystation's requests the way the Docs API does. */
export class FakeGoogleDoc {
  revision = 1;
  calls: string[] = [];
  refusal = '';
  tools = ['drive_search', 'drive_metadata', 'drive_export', 'drive_save_doc', 'drive_doc_read', 'drive_doc_edit'];
  mayEdit = true;
  constructor(public paras: Para[], readonly title = 'Plan') {}
  static of(...lines: string[]): FakeGoogleDoc {
    return new FakeGoogleDoc(lines.map((line) => ({ text: line.replace(/^(# |- )/, ''), style: line.startsWith('# ') ? 'HEADING_1' : 'NORMAL_TEXT', bullet: line.startsWith('- ') })));
  }
  get lines(): string[] { return this.paras.map(({ text, style, bullet }) => `${style === 'NORMAL_TEXT' ? '' : `${style} `}${bullet ? '- ' : ''}${text}`); }
  private starts(): number[] { let at = 1; return this.paras.map((para) => { const start = at; at += para.text.length + 1; return start; }); }

  raw(): unknown {
    const starts = this.starts();
    return { title: this.title, ...(this.mayEdit ? { revisionId: `r${this.revision}` } : {}), lists: { L: { listProperties: { nestingLevels: [{ glyphSymbol: '●' }] } } },
      body: { content: [{ endIndex: 1, sectionBreak: {} }, ...this.paras.map(({ text, style, bullet }, i) => {
        const [startIndex, endIndex] = [starts[i]!, starts[i]! + text.length + 1];
        return { startIndex, endIndex, paragraph: { elements: [{ startIndex, endIndex, textRun: { content: `${text}\n`, textStyle: {} } }], paragraphStyle: { namedStyleType: style }, ...(bullet ? { bullet: { listId: 'L' } } : {}) } };
      })] } };
  }
  private find(index: number): { i: number; at: number } {
    const starts = this.starts();
    const i = starts.findIndex((start, n) => index >= start && index <= start + this.paras[n]!.text.length);
    if (i < 0) throw new LibraryInputError('Service returned HTTP 400.');
    return { i, at: index - starts[i]! };
  }
  private insert(index: number, text: string): void {
    const { i, at } = this.find(index);
    const para = this.paras[i]!;
    this.paras.splice(i, 1, ...(para.text.slice(0, at) + text + para.text.slice(at)).split('\n').map((part) => ({ ...para, text: part })));
  }
  private remove(from: number, to: number): void {
    const [a, b] = [this.find(from), this.find(to)];
    this.paras.splice(a.i, b.i - a.i + 1, { ...this.paras[b.i]!, text: this.paras[a.i]!.text.slice(0, a.at) + this.paras[b.i]!.text.slice(b.at) });
  }
  private each(range: { startIndex: number; endIndex: number }, change: (para: Para) => void): void {
    const starts = this.starts();
    this.paras.forEach((para, i) => { if (starts[i]! < range.endIndex && starts[i]! + para.text.length + 1 > range.startIndex) change(para); });
  }
  edit(requests: readonly Request[]): void {
    for (const request of requests) {
      if (request.insertText) this.insert(request.insertText.location.index, request.insertText.text);
      if (request.deleteContentRange) this.remove(request.deleteContentRange.range.startIndex, request.deleteContentRange.range.endIndex);
      if (request.updateParagraphStyle) this.each(request.updateParagraphStyle.range, (para) => { para.style = request.updateParagraphStyle.paragraphStyle.namedStyleType; });
      if (request.createParagraphBullets) this.each(request.createParagraphBullets.range, (para) => { para.bullet = true; });
      if (request.deleteParagraphBullets) this.each(request.deleteParagraphBullets.range, (para) => { para.bullet = false; });
    }
    this.revision += 1;
  }
  get broker(): ConnectorBroker {
    return {
      accountsFor: () => [{ id: 'a', project: '', provider: 'drive', label: 'Google Docs for Research', tools: this.tools, status: 'connected', createdAt: 1 }],
      operatorInvoke: async (_id: string, name: string, input: Request) => {
        this.calls.push(name);
        validateJson(CONNECTOR_PROVIDERS.find((item) => item.id === 'drive')!.tools.find((item) => item.name === name)!.inputSchema, input);
        if (name === 'drive_export') return { text: this.paras.map((para) => para.text).join('\n') };
        if (name === 'drive_metadata') return { name: this.title };
        if (name === 'drive_doc_read') return structuredClone(this.raw());
        if (this.refusal) throw new LibraryInputError(this.refusal);
        if (input.revisionId !== `r${this.revision}`) throw new LibraryInputError('Service returned HTTP 400.');
        this.edit(input.requests);
        return {};
      },
    } as unknown as ConnectorBroker;
  }
}
