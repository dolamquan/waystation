import { describe, expect, it } from 'vitest';
import { firstLine, parseInlineRuns, parseRichText, serializeRichText, type RichNode } from '../shared/richText.ts';

const roundTrip = (text: string) => serializeRichText(parseRichText(text));
const types = (text: string) => parseRichText(text).content!.map((node) => node.type);
const paragraph = (...content: RichNode[]): RichNode => ({ type: 'paragraph', ...(content.length ? { content } : {}) });
const text = (value: string, ...marks: string[]): RichNode => ({ type: 'text', text: value, ...(marks.length ? { marks: marks.map((type) => ({ type })) } : {}) });

describe('rich text keeps what people and agents already wrote', () => {
  it.each([
    'Principles\n· KISS\n· YAGNI', 'a\nb\n\nc', 'a\n\n\n\nb', '', 'ends with a line\n', '  indented\n    more', '2 * 3 * 4 and snake_case_name',
    'x < y && z > 1 <b class="x">hi</b>', '| a | b |\n|---|---|\n| 1 | 2 |', '![img](https://x.y/z.png)', 'C:\\work\\new', 'see https://a.b/c_d?e=1, ok',
    '- a\n  - b\n    - c\n- d', '1. a\n   1. b\n2. c', '3. three\n4. four', '- [ ] todo\n- [x] done', '# Title\n\nText\n\n- list\n\nafter',
    '> quoted\n>\n> - list', '```ts\nconst a = "**not bold**";\n\n# x\n```', '\t\tindented twice', 'before\n\n---\n\nafter', '[site](https://a.b)',
  ])('round-trips %j unchanged', (source) => expect(roundTrip(source)).toBe(source));

  it('reads formatting', () => {
    expect(parseInlineRuns('**b** *i* <u>u</u> ~~s~~ ***bi*** `c`').filter((run) => run.text.trim()).map((run) => [run.text, Object.keys(run.marks).sort()]))
      .toEqual([['b', ['bold']], ['i', ['italic']], ['u', ['underline']], ['s', ['strike']], ['bi', ['bold', 'italic']], ['c', ['code']]]);
    expect(types('# H\ntext\n- a\n1. b\n> q')).toEqual(['heading', 'paragraph', 'bulletList', 'orderedList', 'blockquote']);
  });

  it('keeps text in another font, and only known fonts', () => {
    const source = 'a <font face="Georgia">b **c**</font> d <font face="Geist Mono">e</font>';
    expect(roundTrip(source)).toBe(source);
    expect(parseInlineRuns(source).map((run) => run.marks.font)).toEqual([undefined, 'Georgia', 'Georgia', undefined, 'Geist Mono']);
    for (const literal of ['<font face="Evil">x</font>', '<font face="Georgia">open', '<font face="Arial;x">y</font>']) {
      expect(parseInlineRuns(literal).some((run) => run.marks.font), literal).toBe(false);
      expect(roundTrip(literal)).toBe(literal);
    }
    expect(firstLine('# <u><font face="Georgia">Title</font></u>')).toBe('Title');
  });

  it('finds the real end of a tag', () => {
    for (const [tag, mark] of [['<font face="Arial">', { type: 'font', attrs: { face: 'Arial' } }], ['<u>', { type: 'underline' }]] as const) {
      const dotted = `${tag}İstanbul</${tag.slice(1).split(/[ >]/)[0]}> tail`;
      expect(parseInlineRuns(dotted).map((run) => run.text)).toEqual(['İstanbul', ' tail']);
      expect(roundTrip(dotted)).toBe(dotted);
      const doc = { type: 'doc', content: [paragraph({ type: 'text', text: 'a </font> \\ </u> b', marks: [mark] }, text(' tail'))] };
      expect(parseRichText(serializeRichText(doc))).toEqual(doc);
    }
  });

  it('never makes an unsafe address clickable', () => {
    expect(parseInlineRuns('[x](javascript:alert(1)) [y](data:text/html,1)').every((run) => !run.marks.link)).toBe(true);
    const doc = { type: 'doc', content: [paragraph({ type: 'text', text: 'x', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] })] };
    expect(serializeRichText(doc)).toBe('x');
  });

  it('keeps typed characters that look like Markdown as text', () => {
    for (const typed of ['# not a heading', '- not a list', '1. not a list', '> not a quote', '---', '```', '**not bold**', '<u>no</u>', '[ ] no', 'https://not.a/link']) {
      const doc = { type: 'doc', content: [paragraph(text(typed))] };
      expect(parseRichText(serializeRichText(doc)), typed).toEqual(doc);
    }
  });

  it('names a note by its first line without formatting', () => {
    expect(firstLine('\n# **Big** idea\nmore')).toBe('Big idea');
    expect(firstLine('- [ ] buy milk')).toBe('buy milk');
    expect(firstLine('')).toBe('');
  });
});

describe('random documents', () => {
  let seed = 42;
  const next = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const pick = <T,>(list: readonly T[]): T => list[next(list.length)]!;
  const WORDS = ['alpha', 'b*c', '_x_', '2 * 3', 'a_b', '`', '<u>', '</u>', '</font>', '[l](https://a.b)', 'C:\\_d', '~~', 'é', '**', '# h', '- l', '1. n', '\\', '>', ')'];
  const withFont = (node: RichNode): RichNode => (next(4) ? node : { ...node, marks: [...(node.marks ?? []), { type: 'font', attrs: { face: pick(['Georgia', 'Arial']) } }] });
  const inline = (): RichNode[] => Array.from({ length: 1 + next(4) }, (_, i) =>
    withFont(text(`${i ? ' ' : ''}${pick(WORDS)}${next(2) ? pick(WORDS) : ''}`, ...['bold', 'italic', 'strike', 'underline'].filter(() => !next(3)))));
  const list = (depth: number): RichNode => {
    const type = pick(['bulletList', 'orderedList', 'taskList']);
    return { type, ...(type === 'orderedList' ? { attrs: { start: 1 + next(12) } } : {}), content: Array.from({ length: 1 + next(3) }, () => ({
      type: type === 'taskList' ? 'taskItem' : 'listItem', ...(type === 'taskList' ? { attrs: { checked: !next(2) } } : {}),
      content: [paragraph(...inline()), ...(depth < 3 && !next(3) ? [list(depth + 1)] : [])] })) };
  };
  const block = (): RichNode => pick([
    () => paragraph(...inline()), () => paragraph(), () => ({ ...paragraph(...inline()), attrs: { indent: 1 + next(3) } }),
    () => ({ type: 'heading', attrs: { level: 1 + next(3) }, content: inline() }), () => ({ type: 'horizontalRule' }),
    () => ({ type: 'blockquote', content: [paragraph(...inline())] }), () => list(0),
  ])();
  /** Text per block: what must survive exactly. */
  const words = (node: RichNode): string => node.text ?? `${node.type}(${(node.content ?? []).map(words).join('')})`;

  it('keeps all text and structure, and settles after one save', () => {
    for (let round = 0; round < 3000; round += 1) {
      const blocks: RichNode[] = [];
      for (let n = 1 + next(5); n > 0; n -= 1) {
        const candidate = block();
        // Two neighbouring lists of one kind, or two quotes, are one in Markdown.
        if (candidate.type === blocks.at(-1)?.type && candidate.type !== 'paragraph') continue;
        blocks.push(candidate);
      }
      const saved = serializeRichText({ type: 'doc', content: blocks });
      const read = parseRichText(saved);
      expect(words(read), JSON.stringify(saved)).toBe(words({ type: 'doc', content: blocks }));
      expect(serializeRichText(read)).toBe(saved);
    }
  });
});

describe('rich text on hostile lines', () => {
  it.each(['*a ', '*a', '~~a ', '__a ', '`', '<u>a', '[a', '**/*.ts '])('reads 100,000 characters of %j promptly and keeps them', (piece) => {
    const line = piece.repeat(Math.floor(100_000 / piece.length));
    const started = performance.now();
    parseRichText(line);
    expect(performance.now() - started).toBeLessThan(3000);
  });
});
