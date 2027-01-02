import type { DocEdit } from './googleDoc.ts';
import { serializeInlineRuns } from './richText.ts';

/** The Research workspace: projects of sources and notes that a coding agent reads, searches and writes. */

/**
 * Agents whose every tool call can be checked against the research limits (daemon/managed/researchGuard.ts).
 * Not Codex: its sandbox lets shell commands read the whole disk, which a source could talk it into doing.
 */
export const RESEARCH_VENDORS: readonly string[] = ['claude', 'copilot'];

export type ResearchSourceKind = 'pdf' | 'web' | 'text';

/** What answers may rest on: the project's own sources, or those and the web. */
export type ResearchScope = 'sources' | 'web';

/** A paper, page or file the operator added (`S1`), or a web page the agent opened for an answer (`W1`). */
export interface ResearchSource {
  /** `S1`, `S2`…: what citations use. Never reused inside a project. */
  readonly id: string;
  readonly title: string;
  readonly kind: ResearchSourceKind;
  readonly url?: string;
  readonly authors?: string;
  readonly year?: string;
  readonly pages?: number;
  /** Where it is in an Obsidian vault, when it came from there or was saved there. */
  readonly vaultId?: string;
  readonly vaultPath?: string;
  /** The Google document it was read from, so that its text can be read again. */
  readonly googleDoc?: boolean;
  /** Characters of readable text. Near zero for a scanned PDF. */
  readonly chars: number;
  readonly addedAt: number;
}

/** Little or no text per page: the pages are images, and the PDF itself has to be read. */
export const isScanned = (source: Pick<ResearchSource, 'kind' | 'chars' | 'pages'>): boolean => source.kind === 'pdf' && source.chars < 25 * (source.pages ?? 1);

export const isWebPage = (source: Pick<ResearchSource, 'id'>): boolean => source.id.startsWith('W');

/** The site a link leads to, as people name it. */
export function siteOf(url: string | undefined): string {
  try { return url ? new URL(url).hostname.replace(/^www\./, '') : ''; } catch { return ''; }
}

/** A picture kept in the project: one the agent found on the web, or one the operator sent. */
export interface ResearchImage {
  /** `I1`, `I2`… */
  readonly id: string;
  /** Its name in the images folder. */
  readonly file: string;
  /** Where it is from: the image itself, and the page that shows it. */
  readonly url?: string;
  readonly pageUrl?: string;
}

export interface ResearchProject {
  readonly id: string;
  readonly title: string;
  readonly question: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly sources: readonly ResearchSource[];
  readonly nextSource: number;
  /** What the last question could draw on. */
  readonly scope?: ResearchScope;
  /** Pages the agent opened on the web, kept as they were so that citations of them can be checked. */
  readonly webPages?: readonly ResearchSource[];
  readonly nextWebPage?: number;
  readonly images?: readonly ResearchImage[];
  readonly nextImage?: number;
  /** Changes the agent suggested to Google documents. */
  readonly docEdits?: readonly DocEdit[];
  readonly nextDocEdit?: number;
  /** The Obsidian vault that keeps the project's notes, and their folder in it. Its agent can search the whole vault. */
  readonly vaultId?: string;
  readonly vaultFolder?: string;
  /** The conversation's agent, kept after it stops so the conversation can continue. */
  readonly agentId?: string;
  readonly vendor?: string;
  readonly model?: string;
}

export interface ResearchNoteSummary {
  /** File name without `.md`. */
  readonly id: string;
  readonly title: string;
  readonly excerpt: string;
  readonly updatedAt: number;
}

export interface ResearchNote extends ResearchNoteSummary {
  readonly content: string;
  /** Changes with the content; a save must name the revision it started from. */
  readonly revision: string;
}

export interface ResearchMessage {
  readonly ts: number;
  readonly role: 'you' | 'agent' | 'error';
  readonly text: string;
  /** Ids of the pictures sent with it. */
  readonly images?: readonly string[];
  /** The suggested change to a Google document that it shows. */
  readonly docEdit?: string;
}

export interface ResearchAgentState {
  readonly id: string;
  readonly vendor: string;
  readonly model?: string;
  readonly status: 'busy' | 'idle' | 'waiting' | 'stopped';
  readonly activity?: string;
  /** Why the last turn ended without finishing. */
  readonly error?: string;
}

export interface ResearchSnapshot {
  readonly project: ResearchProject;
  readonly notes: readonly ResearchNoteSummary[];
  readonly messages: readonly ResearchMessage[];
  readonly agent?: ResearchAgentState;
  /** An Obsidian vault is connected, so notes can be copied there. */
  readonly canExport: boolean;
  /** Why the notes cannot be reached, when the vault that keeps them is missing. */
  readonly vaultProblem?: string;
}

export interface GoogleDocResult {
  readonly title: string;
  readonly url: string;
  readonly modifiedAt: number;
}
export interface GoogleState {
  /** The Google account that is signed in. */
  readonly account?: { readonly id: string; readonly label: string };
  /** Notes can be saved as Google Docs. */
  readonly canSave: boolean;
  /** Documents can be changed from the chat. */
  readonly canEdit: boolean;
  /** What to register at Google for the sign-in. */
  readonly redirectUri: string;
}

export interface PaperResult {
  readonly title: string;
  readonly authors: string;
  readonly year: string;
  readonly abstract: string;
  readonly url: string;
}

export type ResearchTaskId = 'find' | 'review' | 'deep-dive' | 'compare' | 'visualize';

export interface ResearchTask {
  readonly id: ResearchTaskId;
  readonly label: string;
  readonly hint: string;
  /** How many sources must be selected first. */
  readonly minSources: number;
}

export const RESEARCH_TASKS: readonly ResearchTask[] = [
  { id: 'find', label: 'Find sources', hint: 'Search the web for papers worth adding', minSources: 0 },
  { id: 'review', label: 'Literature review', hint: 'Synthesise every source into a cited note', minSources: 0 },
  { id: 'deep-dive', label: 'Deep dive', hint: 'Problem, method, results and limits of one source', minSources: 1 },
  { id: 'compare', label: 'Compare', hint: 'Set the selected sources side by side', minSources: 2 },
  { id: 'visualize', label: 'Visualise', hint: 'Draw a chart or diagram of the key idea', minSources: 0 },
];

/** A note's title is its opening heading. Changes that heading, or adds one above a note that starts with text. */
export function retitleNote(content: string, title: string): string {
  const typed = title.replace(/\s+/g, ' ').trim().slice(0, 160);
  if (!typed) return content;
  const name = serializeInlineRuns([{ text: typed, marks: {} }]);
  const opening = /^(\s*#{1,3}[ \t]+)[^\r\n]*/;
  // A properties block (--- … ---) has to stay the first thing in the file.
  const properties = /^---\r?\n(?:[^\r\n]*\r?\n)*?---[ \t]*(?:\r?\n|$)/.exec(content)?.[0] ?? '';
  const body = content.slice(properties.length);
  return properties + (opening.test(body) ? body.replace(opening, (_, marks: string) => marks + name) : `# ${name}\n\n${body.trimStart()}`);
}

/** Everything a citation can name. */
export const citable = (project: Pick<ResearchProject, 'sources' | 'webPages'>): readonly ResearchSource[] => [...project.sources, ...project.webPages ?? []];
/** Until the operator chooses, a project without sources can only be answered from the web. */
export const scopeOf = (project: Pick<ResearchProject, 'scope' | 'sources'>): ResearchScope => project.scope ?? (project.sources.length ? 'sources' : 'web');

export interface CitedPart { readonly text: string; readonly source?: string; readonly page?: number; /** Which of the quotes `takeQuotes` found belongs to it. */ readonly quote?: number }

const CITATION = /\[([SW]\d{1,4})(?:,?\s+pp?\.?\s*(\d{1,4})(?:\s*[-–]\s*\d{1,4})?)?(\uE002(\d+)\uE003)?\]/g;

/** Splits text around `[S1]`, `[S1 p.4]` and `[W2]` citations. */
export function splitCitations(text: string): CitedPart[] {
  const parts: CitedPart[] = [];
  let from = 0;
  for (const match of text.matchAll(CITATION)) {
    if (match.index > from) parts.push({ text: text.slice(from, match.index) });
    parts.push({ text: match[0].replace(match[3] ?? '', ''), source: match[1], ...(match[2] ? { page: Number(match[2]) } : {}), ...(match[4] ? { quote: Number(match[4]) } : {}) });
    from = match.index + match[0].length;
  }
  if (from < text.length) parts.push({ text: text.slice(from) });
  return parts;
}

/** Web links in an agent's reply, offered as sources to add. */
export function linksIn(text: string): string[] {
  const found = [...text.matchAll(/https?:\/\/[^\s<>()[\]\\"'`]+/gi)].map((match) => match[0].replace(/[.,;:!?*_~]+$/, ''));
  return [...new Set(found)].slice(0, 20);
}

const PAGE_MARK = /^\[page (\d+)\]$/;

/** A source's text split at its `[page N]` lines. Text without page marks is one part with no number. */
export function splitPages(text: string): { readonly page?: number; readonly text: string }[] {
  const pages: { page?: number; lines: string[] }[] = [{ lines: [] }];
  for (const line of text.split('\n')) {
    const mark = PAGE_MARK.exec(line);
    if (mark) pages.push({ page: Number(mark[1]), lines: [] });
    else pages.at(-1)!.lines.push(line);
  }
  return pages.map(({ page, lines }) => ({ ...(page ? { page } : {}), text: lines.join('\n').trim() }))
    .filter((part) => part.page !== undefined || part.text);
}
