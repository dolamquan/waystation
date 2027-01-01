import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { startServer } from '../daemon/api/server.ts';
import { Tower } from '../daemon/tower.ts';
import { researchBlocks, takeMath } from '../shared/researchText.ts';
import { tempDir } from './helpers.ts';

const kinds = (text: string) => researchBlocks(text).map((block) => block.kind);

describe('tables, equations and visuals in research text', () => {
  it('splits a reply into its parts, in order', () => {
    const blocks = researchBlocks('Intro [S1].\n\n| Model | BLEU |\n|---|---:|\n| A \\| B | 28.4 [S1 p.8] |\n| C |\n\n![Loss by step [S1 p.3]](visuals/loss-curve.html)\n$$\nE = mc^2\n$$\nEnd');
    expect(blocks.map((block) => block.kind)).toEqual(['text', 'table', 'visual', 'math', 'text']);
    expect(blocks[1]).toMatchObject({ head: [{ text: 'Model' }, { text: 'BLEU' }], rows: [[{ text: 'A | B' }, { text: '28.4 [S1 p.8]' }], [{ text: 'C' }, { text: '' }]] });
    expect(blocks[2]).toEqual({ kind: 'visual', id: 'loss-curve', caption: 'Loss by step [S1 p.3]' });
    expect(blocks[3]).toEqual({ kind: 'math', tex: 'E = mc^2' });
  });

  it('takes equations out before formatting is read, and leaves prices, code and links alone', () => {
    expect(takeMath('Use $\\{a_i * b_i * c\\}$ and \\(x\\).').math.map((part) => part.tex)).toEqual(['\\{a_i * b_i * c\\}', 'x']);
    for (const text of ['It costs $5 and $10.', 'Between $5-$10', '`$HOME/$x$`', '[a](https://a.org/$b$)']) expect(takeMath(text), text).toEqual({ text, math: [] });
  });

  it('leaves code blocks and unfinished parts as text', () => {
    expect(kinds('```\n| a | b |\n|---|---|\n![x](visuals/x.html)\n$$\n```')).toEqual(['text']);
    expect(kinds('$$ never closed')).toEqual(['text']);
    expect(kinds('a | b\nno divider')).toEqual(['text']);
    for (const text of ['![x](visuals/../x.html)', '![x](https://a.org/x.html)', 'See ![x](visuals/x.html)']) expect(kinds(text), text).toEqual(['text']);
  });

  it('stays fast on hostile text', () => {
    const started = Date.now();
    for (const piece of ['$', '$a', '\\(', '|', '|-', '![[', '`', '$$\n', '[a](', '[[]', '[a]']) for (const lead of ['', '![']) researchBlocks(lead + piece.repeat(20_000));
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it('shows a table with an absurd number of cells as text', () => {
    const wide = `${'|a'.repeat(900)}|\n${'|-'.repeat(900)}|\n${'|\n'.repeat(1100)}`;
    expect(kinds(wide)).toEqual(['text']);
  });
});

describe('the page visuals run in', () => {
  let server: Server | undefined;
  let tower: Tower | undefined;
  afterEach(async () => { server?.close(); await tower?.shutdown(); });
  it('is sandboxed without network, unlike the app around it', async () => {
    tower = new Tower(':memory:', { researchRoot: tempDir('research-frame-') });
    server = await startServer({ tower, port: 47463, host: '127.0.0.1', token: 'visual-test-token-0123456789' });
    const response = await fetch('http://127.0.0.1:47463/research-visual', { headers: { connection: 'close' } });
    const csp = response.headers.get('content-security-policy') ?? '';
    expect(csp).toMatch(/sandbox allow-scripts;/);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-src 'none'");
    expect(csp).not.toMatch(/allow-same-origin|connect-src|https?:/);
    expect(response.headers.get('x-frame-options')).toBeNull();
  });
});
