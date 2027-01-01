/**
 * Characters a reader cannot see or that change the order text appears in: control codes, zero-width and direction marks,
 * variation selectors and Unicode "tags". Agents read them, so hidden ones could carry instructions past an approval.
 */
// eslint-disable-next-line no-control-regex, no-misleading-character-class
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}]/gu;

export const visible = (text: string): string => text.replace(HIDDEN, '');

/** The same for every piece of text in what an agent returned. */
export function visibleValue(value: unknown): unknown {
  if (typeof value === 'string') return visible(value);
  if (Array.isArray(value)) return value.map(visibleValue);
  return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, visibleValue(entry)])) : value;
}

/** Shortens without cutting an emoji in half. */
export function clip(text: string, size: number): string {
  const letters = [...text];
  return letters.length > size ? `${letters.slice(0, size - 1).join('').trimEnd()}…` : text;
}
