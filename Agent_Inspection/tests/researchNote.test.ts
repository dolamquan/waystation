import { describe, expect, it } from 'vitest';
import { bodyUnder, editableHead, EMBED, INLINE_MATH, linkParts, noteFormat, noteParts, parseResearchNote, parseResearchText, serializeResearchNote, wordCount } from '../shared/researchNote.ts';
import { tableAlignment, tableCells, writeTable } from '../shared/researchText.ts';

const roundTrip = (text: string): string => serializeResearchNote(parseResearchNote(text));
const NOTE = `First paragraph with [S1 p.4] and [[Papers/A_b_c.pdf#page=4|the paper]].

Second, with $\\alpha_{i} \\{x\\}$ inline and **bold**.
Its second line.

| Model | Top-5 |
|:--|--:|
| BM25 | 42.6 |

$$
\\frac{a_1}{b} \\\\ c
$$

![A chart [S1]](visuals/chart.html)

- one
- two

> [!note] Mind this
> Text of it.

\`\`\`js
const cost = "$5 [[x]]";
\`\`\``;

describe('research notes while editing', () => {
  it('saves an untouched note as it was, whatever it holds', () => { expect(roundTrip(NOTE)).toBe(NOTE); });

  it('keeps tables, equations and visuals as blocks of their own', () => {
    const doc = parseResearchNote(NOTE);
    expect(doc.content!.filter((node) => node.type === EMBED).map((node) => node.attrs?.kind)).toEqual(['table', 'math', 'visual']);
    expect(JSON.stringify(doc)).toContain(INLINE_MATH);
    expect(doc.content!.filter((node) => node.type === 'paragraph')).toHaveLength(2);
  });

  it('never escapes links and citations, even where other text needs it', () => {
    const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Literal *stars* near [[My_note_x]] and [S2 p.1]' }] }] };
    expect(serializeResearchNote(doc)).toBe('Literal \\*stars\\* near [[My_note_x]] and [S2 p.1]');
  });

  it('leaves code alone inside quotes, callouts and lists', () => {
    for (const text of [
      '> ```bash\n> if [[ -f "$a$" ]]; then see [S1]\n> ```', '> [!note] Run\n> ```\n> echo $x$ [[y]]\n> ```\n\nafter $z$',
      '- ```\n  a\n\n\n  b $x$\n  ```\n- c',
      '- ```js\n  x = "$a$ [[b]]"\n  ```\n- next [[Note]]', '1. one\n   ```\n   $a$ [S1]\n   ```\n\nend', '```\n> ```\n[[a]] $b$ | x |\n```\n\nend [[c]]',
    ]) {
      const once = roundTrip(text);
      expect(once.replace(/[\s>]|```$/g, ''), text).toBe(text.replace(/[\s>]|```$/g, ''));
      expect(once, text).not.toMatch(/[\uE000-\uE007]/);
      expect(roundTrip(once), text).toBe(once);
    }
  });

  it('keeps tab-indented code, fences with more than a language and equations in quotes', () => {
    const code = (text: string): string => /(?:`{3}|~{3}).*\n([^]*?)\n\s*(?:`{3}|~{3})/.exec(text)![1]!.replace(/^\s+/gm, '');
    for (const text of [
      '- x\n\t```\n\ty = a*b  # __z__\n\t```', '- x\n\t- y\n\n\t\t```py\n\t\tz_a *b*\n\t\t```', '- x\n\t- ```py\n\t  z_a *b*\n\t  ```',
      '```{python}\na_b = x**2  # __init__\n```', '``` sh copy\n\\*b\n```', '```js title="x"\n\\*b $a$\n```', '~~~ a`b\n__z__\n~~~', '  ```\n  __z__\n  ```',
    ]) {
      const once = roundTrip(text);
      expect(code(once), text).toBe(code(text));
      expect(roundTrip(once), text).toBe(once);
    }
    for (const text of ['> [!note]\n> $$\n> a \\\\\n> b \\{c\\}\n> $$', '- $$\n  a \\\\ b\n  $$', 'a \\[x](y)', '\\<tag>']) expect(roundTrip(text), text).toBe(text);
  });

  it('writes blocks nobody edited exactly as they were', () => {
    const { parse, serialize } = noteFormat();
    const text = '* one\n* two\n\n~~~ {r}\nx __y__\n~~~\n\nline *a*\nline __b__\n\n1) odd\n\n***\n\n>no space\n\nlast';
    const doc = parse(text);
    expect(serialize(doc)).toBe(text);
    const edited = { ...doc, content: [...doc.content!.slice(0, -1), { type: 'paragraph', content: [{ type: 'text', text: 'new' }] }] };
    expect(serialize(edited)).toBe(text.replace(/last$/, 'new'));
    // An unfinished code block is closed, so it cannot take in what follows.
    const open = noteFormat();
    expect(open.serialize(open.parse('```\ncode'))).toBe('```\ncode\n```');
  });

  it('keeps table cells beyond the headings and properties after a byte order mark', () => {
    expect(writeTable(tableCells('| a | b |\n|---|---|\n| 1 | 2 | 3 |'))).toBe('| a | b |  |\n| --- | --- | --- |\n| 1 | 2 | 3 |');
    expect(noteParts('\uFEFF---\ntags: [a]\n---\nhi').properties).toEqual([{ name: 'tags', value: 'a' }]);
  });

  it('keeps escaped dollar signs and rules what they are', () => {
    expect(roundTrip('price \\$x\\$ here')).toBe('price \\$x\\$ here');
    expect(roundTrip('a\n\n* * *\n\nb')).toBe('a\n\n---\n\nb');
    expect(editableHead('---\ntags: [a]\n---')).toBe('---\ntags: [a]\n---\n\n');
  });

  it('settles after one pass on loosely written Markdown', () => {
    for (const text of ['a\n\n\n\nb', '- a\n\n  more\n- b', '> a\n>\n> b', '\tindented\n\ntext', 'x | y\nno table', '$5 and $6', '`$x$` and [a](https://x.y/$b$)', '1. a\n   - b\n\nend', '| a |\n|---|\ntext', '']) {
      const once = roundTrip(text);
      expect(roundTrip(once), text).toBe(once);
      expect(once.replace(/[\s\\]/g, ''), text).toBe(text.replace(/[\s\\]/g, ''));
    }
    expect(roundTrip('a\n\n\n\nb')).toBe('a\n\nb');
  });
});

describe('research text for reading', () => {
  it('uses blank lines as the space between paragraphs', () => {
    const { content } = parseResearchText('one\ntwo\n\nthree');
    expect(content!.map((node) => node.content!.map((child) => child.text ?? child.type))).toEqual([['one', 'hardBreak', 'two'], ['three']]);
  });

  it('reads callouts', () => {
    expect(parseResearchText('> [!warning] Small sample\n> Only 12 runs.').content![0]).toMatchObject({ type: 'blockquote', attrs: { callout: 'warning', title: 'Small sample' }, content: [{ content: [{ text: 'Only 12 runs.' }] }] });
    expect(parseResearchText('> [!tip]').content![0]).toMatchObject({ attrs: { callout: 'tip', title: 'Tip' }, content: [] });
    expect(parseResearchText('> plain').content![0]!.attrs).toBeUndefined();
  });
});

describe('the parts of a note', () => {
  it('takes properties and title apart, and puts edited text back', () => {
    const content = '---\ntags: [paper, "x"]\ntitle: "A \\"b\\""\n---\n\n# Title here\n\nBody\n';
    const parts = noteParts(content);
    expect(parts).toMatchObject({ title: 'Title here', body: 'Body\n' });
    expect(parts.properties).toEqual([{ name: 'tags', value: 'paper, "x"' }, { name: 'title', value: 'A "b"' }]);
    expect(parts.head + parts.body).toBe(content);
    expect(editableHead(content)).toBe(parts.head);
    expect(editableHead('# T')).toBe('# T\n\n');
    expect(editableHead('no title')).toBe('');
    expect(bodyUnder('# T\n\nx', '# T\n\n')).toBe('x');
    expect(bodyUnder('# T', '# T\n\n')).toBe('');
    // A heading typed first in a note without a title stays in the text.
    expect(bodyUnder('# Typed', '')).toBe('# Typed');
    expect(noteParts('text').title).toBeUndefined();
  });

  it('counts words and finds links', () => {
    expect(wordCount('It’s a well-known fact, 42.')).toBe(5);
    expect(linkParts('See [S1 p.2] and [[Plan]].')).toEqual([{ text: '[S1 p.2]', from: 4, kind: 'cite' }, { text: '[[Plan]]', from: 17, kind: 'wiki' }]);
  });

  it('writes a table from its cells', () => {
    const source = '| a | b |\n|:-:|---|\n| 1 \\| 2 | |';
    expect(writeTable(tableCells(source), tableAlignment(source))).toBe('| a | b |\n| :-: | --- |\n| 1 \\| 2 |  |');
    expect(writeTable([['a', 'b'], ['1', '2']])).toBe('| a | b |\n| --- | --- |\n| 1 | 2 |');
  });
});
