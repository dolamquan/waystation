/** Obsidian vaults as Waystation knows them. A vault is an ordinary folder of Markdown, so everything works without Obsidian open. */

export interface VaultRecord {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  /** Where agents may create notes, when `agentWrite` allows it. */
  readonly writeFolder: string;
  readonly agentRead: boolean;
  readonly agentWrite: boolean;
  readonly createdAt: number;
}

export interface VaultAssignment {
  /** `agent:<agent id>` or `folder:<path>`: every agent working in that folder. */
  readonly id: string;
  /** Null keeps the agent or folder away from every vault, the default one included. */
  readonly vaultId: string | null;
  readonly label: string;
}

export interface VaultStatus extends VaultRecord {
  /** The folder is not where it was. */
  readonly missing: boolean;
  /** Used by agents without a vault of their own, and for saved reviews. */
  readonly isDefault: boolean;
  readonly notes: number;
  readonly papers: number;
  /** PDFs whose text has not been read yet. */
  readonly pending: number;
  readonly projects: readonly { readonly id: string; readonly title: string }[];
}

export interface VaultsView {
  readonly vaults: readonly VaultStatus[];
  readonly assignments: readonly VaultAssignment[];
  /** Vaults Obsidian knows about that are not connected here yet. */
  readonly found: readonly { readonly name: string; readonly path: string }[];
  /** Where a new vault goes unless the person says otherwise. */
  readonly suggestedParent: string;
}

export interface VaultFile {
  readonly path: string;
  readonly title: string;
  readonly kind: 'note' | 'pdf';
  readonly modifiedAt: number;
}

/** One passage found by a search. */
export interface PassageHit {
  readonly path: string;
  readonly title: string;
  readonly page?: number;
  readonly heading?: string;
  readonly text: string;
}

/** A passage found from the Research tab, with what opening it means. */
export type LibraryHit = PassageHit & (
  | { readonly in: 'source'; readonly sourceId: string }
  | { readonly in: 'note'; readonly noteId: string }
  | { readonly in: 'vault'; readonly vaultId: string });

export interface WikiPart { readonly text: string; readonly target?: string; readonly page?: number }

const WIKILINK = /\[\[([^\][|#^\n]{1,300})(?:#(?:page=(\d{1,5})|[^\][|\n]{0,300}))?(?:\|([^\][\n]{1,300}))?\]\]/g;

/** Splits text around `[[Note]]`, `[[Paper.pdf#page=4]]` and `[[Note|shown text]]`, as Obsidian writes links. */
export function splitWikilinks(text: string): WikiPart[] {
  const parts: WikiPart[] = [];
  let from = 0;
  for (const match of text.matchAll(WIKILINK)) {
    if (match.index > from) parts.push({ text: text.slice(from, match.index) });
    const target = match[1]!.trim();
    parts.push({ text: match[3]?.trim() || target.replace(/^.*\//, '').replace(/\.md$/i, ''), target, ...(match[2] ? { page: Number(match[2]) } : {}) });
    from = match.index + match[0].length;
  }
  if (from < text.length) parts.push({ text: text.slice(from) });
  return parts;
}
