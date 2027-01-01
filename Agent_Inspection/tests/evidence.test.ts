import { describe, expect, it } from 'vitest';
import { CITATION_SPOT, claimAround, findEvidence, takeQuotes } from '../shared/evidence.ts';
import { splitCitations } from '../shared/research.ts';
import { researchBlocks } from '../shared/researchText.ts';

const SOURCE = `[page 1]
Attention lets a model look at every word. It costs time that grows with the square of the length.

[page 2]
The base model was trained for 100,000 steps, which took 12 hours.
Our best model reaches 28.4 BLEU on the English-to-German task,
improving over the existing best results by over 2 BLEU. We used eight P100 GPUs.

[page 3]
Dropout is applied to the output of each sub-layer. The ﬁnal rate was 0.1 for every model.`;

describe('quotes inside citations', () => {
  it('takes them out, whatever they contain, and gives each citation its own', () => {
    const { text, quotes } = takeQuotes('It wins [S1 p.2 "28.4 *BLEU* | as in [12], $x$"] twice [S2, p. 3 “said "so" here”] and [S1 p.4].');
    expect(quotes).toEqual(['28.4 *BLEU* | as in [12], $x$', 'said "so" here']);
    expect(splitCitations(text).filter((part) => part.source)).toEqual([
      { text: '[S1 p.2]', source: 'S1', page: 2, quote: 0 }, { text: '[S2, p. 3]', source: 'S2', page: 3, quote: 1 }, { text: '[S1 p.4]', source: 'S1', page: 4 }]);
    expect(researchBlocks(text).map((block) => block.kind)).toEqual(['text']);
  });

  it('keeps every citation when a quote is unfinished, shared or followed by more', () => {
    const cites = (text: string) => { const taken = takeQuotes(text); return splitCitations(taken.text).filter((part) => part.source).map((part) => [part.text, part.quote === undefined ? undefined : taken.quotes[part.quote]]); };
    expect(cites('A [S1 p.2 "unfinished) and B [S2 p.3 "real words"].')).toEqual([['[S2 p.3]', 'real words']]);
    expect(cites('[S1 p.2 "a b"; S2 p.3 "c d"]')).toEqual([['[S1 p.2]', 'a b'], ['[S2 p.3]', 'c d']]);
    expect(cites('[S1 p.2 - "a b"] [S1 p.2 "c d." (Table 2)]')).toEqual([['[S1 p.2]', 'a b'], ['[S1 p.2]', 'c d.']]);
  });

  it('leaves code and text without quotes alone, and stays fast on hostile text', () => {
    for (const text of ['`[S1 "x"]`', '```\n[S1 "x"]\n```', '[S1 p.2]', '[S1 "open']) expect(takeQuotes(text)).toEqual({ text, quotes: [] });
    const started = Date.now();
    for (const piece of ['[S1 "', '[S1 p.1 "a', '`', '```', '" ']) takeQuotes(piece.repeat(20_000));
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('finding evidence', () => {
  it('finds a quote across line breaks, case, ligatures and an ellipsis', () => {
    expect(findEvidence(SOURCE, { page: 2, quote: 'English-to-German task, improving over', claim: '' })).toMatchObject({ kind: 'quote', page: 2, match: 'English-to-German task, improving over' });
    expect(findEvidence(SOURCE, { page: 3, quote: 'the final rate', claim: '' })).toMatchObject({ kind: 'quote', match: 'The ﬁnal rate' });
    expect(findEvidence(SOURCE, { page: 2, quote: 'Our best model … by over 2 BLEU', claim: '' }).match).toMatch(/^Our best model reaches .* over 2 BLEU$/);
  });

  it('says where a quote really is, but does not go looking for a very short one', () => {
    expect(findEvidence(SOURCE, { page: 1, quote: 'Dropout is applied to the output', claim: '' })).toMatchObject({ kind: 'quote', page: 3 });
    expect(findEvidence(SOURCE, { page: 2, quote: '28.4', claim: '' })).toMatchObject({ kind: 'quote', match: '28.4' });
    expect(findEvidence(SOURCE, { page: 2, quote: '8.4', claim: '' }).kind).toBe('none');
    expect(findEvidence(SOURCE, { page: 1, quote: '28.4', claim: '' }).kind).toBe('none');
  });

  it('never presents an invented quote as one', () => {
    const found = findEvidence(SOURCE, { page: 2, quote: 'our model reaches 31.2 BLEU on every task', claim: 'The best model reaches 28.4 BLEU.' });
    expect(found).toMatchObject({ kind: 'closest', page: 2 });
    expect(found.match).toContain('28.4 BLEU');
  });

  it('does not accept altered numbers, signs, comparisons or words', () => {
    const kind = (text: string, quote: string) => findEvidence(text, { quote, claim: '' }).kind;
    for (const [text, quote] of [['accuracy improved by 15% overall', 'accuracy improved by 1.5% overall'], ['a result with p > 0.05 throughout', 'a result with p < 0.05 throughout'],
      ['the mean was -3.2', '3.2'], ['the mean was 13.2', '3.2'], ['the mean was 3.21', '3.2'], ['an insignificant improvement overall', 'significant improvement overall'],
      ['it was a ≠ b in every case', 'it was a = b in every case'], ['we saw insignificant gains and more', 'we saw … significant gains']] as const) expect(kind(text, quote), quote).not.toBe('quote');
    for (const [text, quote] of [['the mean was −3.2 here', 'mean was -3.2'], ['costs 9%-19% more', '9%–19% more'], ['our best BLEU1 score', 'our best BLEU'], ['by Schro\u0308dinger in his paper', 'by Schrödinger in'], ['it is 3.2.', '3.2']] as const) expect(kind(text, quote), quote).toBe('quote');
  });

  it('never cuts a character in half', () => {
    expect(findEvidence('we solve for the value 𝑥 here', { quote: 'solve for the value 𝑥', claim: '' }).match).toBe('solve for the value 𝑥');
    expect(findEvidence('a word from Zoe\u0308 here', { quote: 'a word from Zoë', claim: '' }).match).toBe('a word from Zoe\u0308');
  });

  it('ignores a page number for a source without pages', () => {
    const page = { page: 3, claim: 'The model was trained for twelve hours' };
    expect(findEvidence('The model was trained for twelve hours.', { ...page, quote: 'trained for twelve' })).toMatchObject({ kind: 'quote', match: 'trained for twelve' });
    expect(findEvidence('The model was trained for twelve hours.', page).kind).toBe('closest');
  });

  it('finds the closest passage for a claim, only on the cited page', () => {
    expect(findEvidence(SOURCE, { page: 2, claim: 'Training the base model took twelve hours (100,000 steps)' }).match).toBe('The base model was trained for 100,000 steps, which took 12 hours.');
    expect(findEvidence(SOURCE, { claim: 'dropout applied to each sub-layer output' })).toMatchObject({ kind: 'closest', page: 3 });
    expect(findEvidence(SOURCE, { page: 1, claim: 'Dropout was applied to sub-layers' }).kind).toBe('none');
    expect(findEvidence(SOURCE, { page: 9, claim: 'Attention model' }).kind).toBe('none');
    expect(findEvidence('', { claim: '' }).kind).toBe('none');
  });

  it('shows the text around a match', () => {
    expect(findEvidence(SOURCE, { page: 2, quote: 'We used eight P100 GPUs', claim: '' })).toMatchObject({ before: expect.stringMatching(/^… .*2 BLEU\. $/) as string, after: '.' });
  });

  it('copes with the largest source', () => {
    const started = Date.now();
    findEvidence('Some words about a model. '.repeat(77_000), { quote: 'words that are not in there at all', claim: 'a model of other things' });
    findEvidence('there is the model in the other one '.repeat(55_000), { quote: 'the … ere the mox', claim: '' });
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe('the claim a citation belongs to', () => {
  const at = CITATION_SPOT;
  it('is the part since the last citation, or the sentence when that says too little', () => {
    expect(claimAround('First one. The model uses attention layers', '.')).toBe('The model uses attention layers');
    expect(claimAround(`The model uses attention ${at}, and training took twelve hours `, '')).toBe(', and training took twelve hours');
    expect(claimAround(`The model uses attention ${at} ${at}`, '')).toBe('The model uses attention');
    expect(claimAround('First one. The model uses attention.  ', ' Next.')).toBe('The model uses attention.');
    expect(claimAround('', ' reports a BLEU of 28.4. Then more.')).toBe('reports a BLEU of 28.4. Then more.'.split('. ')[0]);
  });
});
