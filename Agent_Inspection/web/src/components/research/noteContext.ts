import { createContext, useContext } from 'react';
import type { ResearchSource } from '../../../../shared/research.ts';
import type { Citation } from './CitedText.tsx';

/** What a note's text needs to draw its citations, visuals and `[[links]]`, also inside the editor. */
export interface NoteLinks {
  readonly projectId: string;
  readonly sources: readonly ResearchSource[];
  readonly onCite: (citation: Citation) => void;
  readonly onLink: (target: string, page?: number) => void;
}

export const NoteLinksContext = createContext<NoteLinks | undefined>(undefined);
export function useNoteLinks(): NoteLinks {
  const links = useContext(NoteLinksContext);
  if (!links) throw new Error('A note block was drawn outside a note.');
  return links;
}
