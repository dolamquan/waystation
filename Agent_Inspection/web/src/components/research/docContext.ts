import { createContext } from 'react';
import type { DocEdit } from '../../../../shared/googleDoc.ts';

/** What the document cards in a conversation share with it. Outside a conversation the documents can still be read. */
export interface DocContextValue {
  readonly edits: readonly DocEdit[];
  /** Goes up with every change saved from here, so that open documents are read again. */
  readonly version: number;
  readonly onChanged: () => void;
}
export const NO_EDITS: readonly DocEdit[] = [];
export const DocContext = createContext<DocContextValue>({ edits: NO_EDITS, version: 0, onChanged: () => {} });
