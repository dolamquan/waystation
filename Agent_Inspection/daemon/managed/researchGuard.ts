import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { ResearchAccess } from './types.ts';
import { assertNotInternalHost, assertResolvedHostAllowed } from '../library/urlGuard.ts';

/**
 * Limits for a Research agent. It reads papers and web pages nobody vetted, so text it reads may try to
 * instruct it. It therefore gets no shell and no MCP servers, reads only its project folder (and what Waystation's own
 * library tools hand it), and writes only
 * Markdown notes and visuals (which are shown in a frame without network access, see research/visualFrame.ts). Unlike the team guards this is an allowlist: an unknown tool is refused.
 */

/** The Claude tools a research agent starts with. Web pages are opened with Waystation's own `web_read`, which keeps what was read. */
export const RESEARCH_TOOLS: readonly string[] = ['Read', 'Grep', 'Glob', 'Write', 'Edit', 'WebSearch', 'TodoWrite'];
export const NOTES_FOLDER = 'notes';
export const VISUALS_FOLDER = 'visuals';
export const IMAGES_FOLDER = 'images';

const PATHLESS = /^(TodoWrite|ToolSearch|report_intent|update_todo|(mcp__library__)?(library_(search|read)|google_doc_(read|edit)))$/;
const WEB = /^(WebSearch|web_search|(mcp__library__)?web_(read|image))$/;
const OTHER_FETCH = /^(WebFetch|web_fetch)$/;
const READS = /^(Read|Grep|Glob|view|read|grep|glob|rg)$/;
const WRITES = /^(Write|Edit|MultiEdit|create|edit|write|str_replace|insert)$/;
/** Every input key that can name a file, across the runners' tools. */
const PATH_KEYS = ['file_path', 'path', 'fileName', 'paths'] as const;

const inside = (root: string, target: string): boolean => {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

/** Real path of `path`, or of its nearest existing ancestor plus the rest, so links cannot lead out. */
function realPath(path: string): string {
  let existing = path;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return path;
    rest.unshift(basename(existing));
    existing = parent;
  }
  return resolve(realpathSync.native(existing), ...rest);
}

function isWritable(root: string, real: string): boolean {
  const isIn = (folder: string) => dirname(real) === realPath(join(root, folder));
  return /^[^.~:][^~:]*\.md$/i.test(basename(real)) ? isIn(NOTES_FOLDER) : /^[a-z0-9][\w-]{0,80}\.html$/i.test(basename(real)) && isIn(VISUALS_FOLDER);
}

/** The tools expand `~` and trim spaces after this check, so such a path would mean a different file by then. */
const isRewritten = (value: string): boolean => value !== value.trim() || value.startsWith('~');

function urlViolation(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  try {
    const url = new URL(String(raw));
    if (!/^https?:$/.test(url.protocol)) return 'A research agent can only open web links.';
    assertNotInternalHost(url, 'A research link');
    return undefined;
  }
  catch (error) { return error instanceof TypeError ? 'That link is not valid.' : (error as Error).message; }
}

/** `{C:/Windows,x}` or `{.,x}{.,x}`: paths that only appear once the braces are expanded. */
const CLIMBING_BRACES = /\{[^}]*(?:[\\/:~]|(?<=[{,])\.(?=[,}]))/;
const OUTSIDE = 'A research agent can only open files in its own project folder.';

const WEB_PAGE = /^W\d+\./i;
/** Whether reading or searching these paths (the whole project, when there are none) would show pages kept from the web. */
function reachesWebPages(root: string, paths: readonly string[]): boolean {
  const sources = realPath(join(root, 'sources'));
  if (paths.some((path) => dirname(path) === sources && WEB_PAGE.test(basename(path)))) return true;
  const isSearched = (paths.length ? paths : [root]).some((path) => inside(path, sources));
  return isSearched && existsSync(sources) && readdirSync(sources).some((name) => WEB_PAGE.test(name));
}

/** Why a research agent may not make this call, or undefined when it may. */
export function researchViolation(tool: string, input: Record<string, unknown>, cwd: string, { notesRoot, mayUseWeb = false }: { readonly notesRoot?: string; readonly mayUseWeb?: boolean } = {}): string | undefined {
  if (PATHLESS.test(tool)) return undefined;
  if (OTHER_FETCH.test(tool)) return 'Open web pages with web_read. It keeps the page, so that you can cite it.';
  if (WEB.test(tool)) return mayUseWeb ? urlViolation(input.url) : 'The operator limited this question to the sources in the project. Answer from those, and say what they leave open.';
  const writes = WRITES.test(tool);
  if (!writes && !READS.test(tool)) return `${tool} is not available to a research agent. Use the file tools in this project and web search.`;
  const root = realPath(resolve(cwd));
  const named = PATH_KEYS.flatMap((key) => (input[key] === undefined || input[key] === null ? [] : [input[key]].flat()));
  if (named.some((value) => typeof value !== 'string')) return 'That path is not valid.';
  if ((named as string[]).some(isRewritten)) return 'Name files by their path inside the project folder.';
  // Before the disk is touched: only looking at a `\\\\server\\share` path already signs in to that server.
  const lexical = [resolve(cwd), root, ...(notesRoot ? [resolve(notesRoot)] : [])];
  if ((named as string[]).filter(Boolean).some((path) => /^[\\/]{2}/.test(path) || !lexical.some((folder) => inside(folder, resolve(cwd, path))))) return OUTSIDE;
  const real = (named as string[]).filter(Boolean).map((path) => realPath(resolve(cwd, path)));
  // Notes kept in a vault: the notes folder is a link there, made by Waystation. Only that one place is allowed, and nothing around it.
  const linkedNotes = notesRoot ? realPath(resolve(notesRoot)) : undefined;
  if (real.some((path) => !inside(root, path) && !(linkedNotes && inside(linkedNotes, path)))) return OUTSIDE;
  if (!mayUseWeb && !writes && !/^glob$/i.test(tool) && reachesWebPages(root, real)) return 'The operator limited this question to the sources in the project, so web pages are left out. Use library_search, or name one file such as sources/S1.md.';
  // Glob patterns are paths too, and may climb out in the middle.
  const globs = /^glob$/i.test(tool) ? [input.pattern, input.glob] : [input.glob];
  if (globs.some((glob) => typeof glob === 'string' && (isRewritten(glob) || glob.includes('..') || CLIMBING_BRACES.test(glob) || /^([\\/~]|[a-z]:)/i.test(glob)))) return 'Search patterns are relative to the project folder.';
  if (writes && (real.length === 0 || !real.every((path) => isWritable(root, path)))) {
    return `A research agent can only write notes, as ${NOTES_FOLDER}/<name>.md, and visuals, as ${VISUALS_FOLDER}/<short-name>.html. Sources are read-only.`;
  }
  return undefined;
}

/**
 * `researchViolation`, plus a look at where a link's host name leads: a public name can point into this network.
 * Never throws: both runners let a call through when the check itself fails.
 */
export async function researchDenial(tool: string, input: Record<string, unknown>, cwd: string, access?: Pick<ResearchAccess, 'notesRoot' | 'mayUseWeb'>): Promise<string | undefined> {
  try {
    const violation = researchViolation(tool, input, cwd, { notesRoot: reachable(access?.notesRoot), mayUseWeb: access?.mayUseWeb() ?? false });
    if (violation || typeof input.url !== 'string') return violation;
    await assertResolvedHostAllowed(new URL(input.url).hostname, 'A research link');
    return undefined;
  } catch (error) { return `This call could not be checked, so it was refused: ${(error as Error).message}`; }
}

/** The vault's folder for the notes; none while the vault cannot be reached. */
function reachable(notesRoot?: () => string | undefined): string | undefined {
  try { return notesRoot?.(); } catch { return undefined; }
}
