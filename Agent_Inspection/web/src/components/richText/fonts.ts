import type { RichFont } from '../../../../shared/richText.ts';

/** How each font is asked for. All come with the app or the system, so nothing is downloaded. */
export const FONT_FAMILY: Readonly<Record<RichFont, string>> = {
  Geist: 'var(--font)',
  Arial: 'Arial, Helvetica, sans-serif',
  Verdana: 'Verdana, Geneva, sans-serif',
  Georgia: 'Georgia, serif',
  'Times New Roman': "'Times New Roman', Times, serif",
  'Geist Mono': 'var(--mono)',
};
