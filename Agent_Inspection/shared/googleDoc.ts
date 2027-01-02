/** A Google document as the Research chat shows it, and the changes to it. */

export interface DocRun {
  readonly text: string;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
  readonly strike?: boolean;
  readonly link?: string;
  /** A picture, by its id in the document. */
  readonly image?: string;
}
export type DocStyle = 'title' | 'subtitle' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'normal';
export interface DocParagraph {
  readonly kind: 'paragraph';
  /** Where it starts in the document, as Google counts. */
  readonly start: number;
  readonly style: DocStyle;
  readonly list?: { readonly level: number; readonly marker: string };
  readonly runs: readonly DocRun[];
  /** Its words, when it holds nothing else and can be typed over. */
  readonly text?: string;
}
export interface DocTable { readonly kind: 'table'; readonly start: number; readonly rows: readonly (readonly (readonly DocBlock[])[])[] }
export type DocBlock = DocParagraph | DocTable;

export interface GoogleDocView {
  readonly title: string;
  readonly url: string;
  readonly canEdit: boolean;
  /** Why it cannot be edited here. */
  readonly problem?: string;
  readonly blocks?: readonly DocBlock[];
  /** The document as Markdown, when no Google account is connected. */
  readonly markdown?: string;
}

/** Exact words to replace. Without `find`, the text is added at the end. */
export interface DocChange {
  readonly find: string;
  readonly replace: string;
  /** The document's own words on both sides, as they were when this was suggested. */
  readonly before?: string;
  readonly after?: string;
}

/** Changes an agent suggests. Nothing reaches the document until the operator applies them. */
export interface DocEdit {
  /** `E1`, `E2`… */
  readonly id: string;
  readonly sourceId: string;
  readonly summary: string;
  readonly changes: readonly DocChange[];
  readonly status: 'pending' | 'applied' | 'discarded' | 'failed';
  readonly problem?: string;
  readonly createdAt: number;
}

/** Characters that show nothing, or that change the order in which others are shown. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Variation_Selector}\u034F\u115F\u1160\u17B4\u17B5\u2800\u3164\uFFA0]/u;
/** Where such a character belongs to the writing: in emoji, and between letters of Arabic and Indic scripts. */
const PROPER = /(?<=\p{Extended_Pictographic}|\p{Emoji_Modifier})\uFE0F|(?<=\p{Extended_Pictographic}\uFE0F?|\p{Emoji_Modifier})\u200D(?=\p{Extended_Pictographic})|(?<=\p{Script=Arabic}|\p{M})[\u200C\u200D](?=\p{Script=Arabic}|\p{L})|[\n\t]/gu;
/** Blank space that could push the rest of a change out of sight. */
const VOID = /\n[^\S\n]*\n[^\S\n]*\n[^\S\n]*\n|[^\S\n]{12}/;
/** Why someone who reads `text` would not see all of it. */
export function hiddenIn(text: string): string | undefined {
  if (UNSEEN.test(text.replace(PROPER, ''))) return 'It contains invisible or control characters. Write it with ordinary characters only.';
  return VOID.test(text) ? 'It contains a long stretch of blank space. Leave that out.' : undefined;
}
export const withoutHidden = (text: string): string => text.replace(new RegExp(UNSEEN, 'gu'), '');

const isLowSurrogate = (text: string, at: number): boolean => /[\uDC00-\uDFFF]/.test(text[at] ?? '');

/** What really differs between two texts: the rest keeps its formatting, because it is not written again. */
export function smallestChange(before: string, after: string): { readonly from: number; readonly removed: string; readonly added: string } {
  const most = Math.min(before.length, after.length);
  let from = 0;
  while (from < most && before[from] === after[from]) from += 1;
  if (from && (isLowSurrogate(before, from) || isLowSurrogate(after, from))) from -= 1;
  let tail = 0;
  while (tail < most - from && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
  if (tail && isLowSurrogate(before, before.length - tail)) tail -= 1;
  return { from, removed: before.slice(from, before.length - tail), added: after.slice(from, after.length - tail) };
}
