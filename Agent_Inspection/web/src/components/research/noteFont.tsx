import { useState } from 'react';
import { RICH_FONTS, richFont, type RichFont } from '../../../../shared/richText.ts';
import { FONT_FAMILY } from '../richText/fonts.ts';

const FONT_KEY = 'waystation-research-font';
const DEFAULT_FONT: RichFont = 'Geist';

/** The font for notes: one choice for every note, remembered in this browser. Selected text can have its own; see RichToolbar. */
export function useNoteFont(): readonly [RichFont, (font: RichFont) => void] {
  const [font, setFont] = useState(() => richFont(localStorage.getItem(FONT_KEY)) ?? DEFAULT_FONT);
  return [font, (next) => { localStorage.setItem(FONT_KEY, next); setFont(next); }];
}

export function NoteFontPicker({ value, onChange }: { readonly value: RichFont; readonly onChange: (font: RichFont) => void }) {
  return <select className="research-font" aria-label="Font for all notes" title="Font for all notes" value={value} onChange={(event) => onChange(richFont(event.target.value) ?? DEFAULT_FONT)}>
    {RICH_FONTS.map((font) => <option key={font} value={font} style={{ fontFamily: FONT_FAMILY[font] }}>{font}</option>)}
  </select>;
}
