import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { LibraryInputError } from '../library/types.ts';

/**
 * An Obsidian vault read as what it is on disk: a folder of Markdown files. Works whether or not Obsidian is
 * running. Reads stay inside the vault (no `..`, no symlink escapes, no dot-folders such as .obsidian or .git);
 * writes only create new notes inside one subfolder and never overwrite an existing file.
 */

/** Something the operator can put right, shown as it is. */
export class VaultError extends LibraryInputError {}

const MAX_NOTES = 20_000;
const MAX_NOTE_BYTES = 512 * 1024;
/** Tags and links are looked for in this much of a note. */
const MAX_SCAN_BYTES = 200 * 1024;
const MAX_RESULTS = 50;
const SKIP_DIRS = new Set(['node_modules']);
const TASK_LINE = /^(\s*[-*+]\s+\[)([ xX])(\]\s+)(.+)$/;

const fail = (message: string): never => { throw new VaultError(message); };

/** NTFS spellings that name a different file than the text says: 8.3 short names (OBSIDI~1) and streams (a.md:x). */
const isNtfsAlias = (part: string): boolean => /~\d|:/.test(part);

/** Real path of the nearest existing ancestor (a note or folder that does not exist yet). */
function realAncestor(path: string): string {
  let current = path;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
  return realpathSync.native(current);
}

const outside = (root: string, real: string): boolean => { const rel = relative(root, real); return rel.startsWith('..') || isAbsolute(rel); };

export interface NoteSummary {
  readonly path: string;
  readonly title: string;
  readonly tags: readonly string[];
  readonly modifiedAt: number;
}

export interface Note extends NoteSummary {
  readonly frontmatter?: string;
  readonly links: readonly string[];
  readonly content: string;
}

export interface VaultTask {
  /** 1-based line in the note. */
  readonly line: number;
  readonly text: string;
  readonly done: boolean;
}

interface IndexEntry { readonly mtime: number; readonly title: string; readonly tags: readonly string[]; readonly links: readonly string[] }

/** Folder must exist; a `.obsidian` folder is not required (any folder of Markdown works). */
export function checkVaultPath(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim() || !isAbsolute(raw.trim())) return fail('Enter the absolute path of your vault folder.');
  const path = resolve(raw.trim());
  if (!existsSync(path) || !statSync(path).isDirectory()) return fail('That vault folder does not exist.');
  return realpathSync.native(path);
}

/** A safe sub-folder name for writes, e.g. "Waystation" or "Inbox/Agents". */
export function checkWriteFolder(raw: unknown): string {
  const value = typeof raw === 'string' && raw.trim() ? raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : 'Waystation';
  const bad = (part: string) => !part || part === '.' || part === '..' || part.startsWith('.') || /[<>:"|?*\0]/.test(part);
  if (value.length > 120 || value.split('/').some(bad)) return fail('The write folder must be a plain folder name inside the vault, such as "Waystation".');
  return value;
}

const titleOf = (path: string): string => basename(path, extname(path));

function frontmatterOf(content: string): string | undefined {
  if (!content.startsWith('---')) return undefined;
  const end = content.indexOf('\n---', 3);
  return end > 0 ? content.slice(3, end).trim() : undefined;
}

function tagsOf(content: string): string[] {
  const tags = new Set<string>();
  const listed = frontmatterOf(content)?.match(/^tags:\s*\[?([^\]\n]*)\]?/m)?.[1];
  if (listed) for (const tag of listed.split(/[,\s]+/)) { const clean = tag.replace(/^#/, '').replace(/['"]/g, ''); if (clean) tags.add(clean); }
  for (const match of content.matchAll(/(?:^|\s)#([\p{L}\p{N}_/-]+)/gu)) if (!/^\d+$/.test(match[1])) tags.add(match[1]);
  return [...tags].slice(0, 50);
}

function linksOf(content: string): string[] {
  const links = new Set<string>();
  for (const match of content.matchAll(/\[\[([^\][|#^\n]+)(?:[#^][^\][|\n]*)?(?:\|[^\][\n]*)?\]\]/g)) links.add(match[1].trim());
  return [...links].slice(0, 200);
}

function readCapped(abs: string, max: number): string {
  return readFileSync(abs).subarray(0, max).toString('utf8');
}

export class Vault {
  private readonly index = new Map<string, IndexEntry>();

  private readonly realRoot: string;

  constructor(readonly root: string, readonly writeFolder: string) {
    this.realRoot = existsSync(root) ? realpathSync.native(root) : root;
  }

  /** Resolves a vault-relative note path, refusing anything outside the vault or inside dot-folders. */
  resolveNote(raw: unknown): { abs: string; rel: string } { return this.resolvePath(raw, /\.md$/i); }

  /** The same for a note or a PDF. */
  resolveFile(raw: unknown): { abs: string; rel: string } { return this.resolvePath(raw, /\.(md|pdf)$/i); }

  private resolvePath(raw: unknown, extension: RegExp): { abs: string; rel: string } {
    if (typeof raw !== 'string' || !raw.trim() || raw.length > 1024 || raw.includes('\0')) return fail('A note path is required.');
    const withExt = extension.test(raw.trim()) ? raw.trim() : `${raw.trim()}.md`;
    if (isAbsolute(withExt) || withExt.split(/[\\/]+/).some((part) => part === '..' || part.startsWith('.') || isNtfsAlias(part))) return fail('Note paths are relative to the vault and cannot leave it.');
    const abs = resolve(this.root, withExt);
    const rel = relative(this.root, abs);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return fail('That note is outside the vault.');
    // Checked on the real path of the note, or of its nearest existing folder: a symlinked or junctioned folder cannot lead out.
    if (outside(this.realRoot, realAncestor(abs))) return fail('That note links outside the vault.');
    return { abs, rel: rel.split(sep).join('/') };
  }

  /** Every Markdown file in the vault, skipping dot-folders and symlinked folders. */
  listNotes(): string[] {
    const out: string[] = [];
    const walk = (dir: string) => {
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (out.length >= MAX_NOTES) return;
        if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
        const abs = join(dir, entry.name);
        if (entry.isDirectory() && !lstatSync(abs).isSymbolicLink()) walk(abs);
        else if (entry.isFile() && /\.md$/i.test(entry.name)) out.push(relative(this.root, abs).split(sep).join('/'));
      }
    };
    walk(this.root);
    return out;
  }

  private entry(rel: string): IndexEntry | undefined {
    const abs = join(this.root, rel);
    let mtime: number;
    try { mtime = statSync(abs).mtimeMs; } catch { return undefined; }
    const cached = this.index.get(rel);
    if (cached && cached.mtime === mtime) return cached;
    const content = readFileSync(abs).subarray(0, MAX_SCAN_BYTES).toString('utf8');
    const entry = { mtime, title: titleOf(rel), tags: tagsOf(content), links: linksOf(content) };
    this.index.set(rel, entry);
    return entry;
  }

  read(rawPath: unknown): Note {
    const { abs, rel } = this.resolveNote(rawPath);
    if (!existsSync(abs)) return fail('That note does not exist.');
    const stat = statSync(abs);
    if (stat.size > MAX_NOTE_BYTES) return fail('That note is larger than 512 KB.');
    const content = readFileSync(abs, 'utf8');
    return { path: rel, title: titleOf(rel), tags: tagsOf(content), links: linksOf(content), frontmatter: frontmatterOf(content), content, modifiedAt: stat.mtimeMs };
  }

  /** Notes that link to `target` with [[target]], [[target|…]] or [[target#…]]. */
  backlinks(rawTarget: unknown): NoteSummary[] {
    const target = typeof rawTarget === 'string' ? titleOf(rawTarget.trim()).toLowerCase() : '';
    if (!target) return fail('Name the note to find links to.');
    const found: NoteSummary[] = [];
    for (const rel of this.listNotes()) {
      const entry = this.entry(rel);
      if (entry?.links.some((link) => titleOf(link).toLowerCase() === target)) found.push({ path: rel, title: entry.title, tags: entry.tags, modifiedAt: entry.mtime });
      if (found.length >= MAX_RESULTS) break;
    }
    return found;
  }

  /** Creates a new note in the write folder; an existing name gets " 2", " 3" … instead of being overwritten. */
  create(rawTitle: unknown, rawContent: unknown, subfolder?: string): { path: string } {
    const title = typeof rawTitle === 'string' ? rawTitle.trim().replace(/[\\/:*?"<>|#^[\]\0\r\n]+/g, ' ').replace(/\s+/g, ' ').slice(0, 120).trim() : '';
    if (!title || title.startsWith('.')) return fail('Give the note a title.');
    if (typeof rawContent !== 'string' || Buffer.byteLength(rawContent, 'utf8') > MAX_NOTE_BYTES) return fail('Note content must be text under 512 KB.');
    return this.createFile(subfolder ? `${this.writeFolder}/${checkWriteFolder(subfolder)}` : this.writeFolder, title, '.md', rawContent);
  }

  /** Writes a new file into a folder of the vault. */
  createFile(folder: string, name: string, extension: '.md' | '.pdf', content: string | Buffer): { path: string } {
    const { abs, rel } = this.freePath(folder, name, extension);
    writeFileSync(abs, content, { flag: 'wx' });
    this.index.delete(rel);
    return { path: rel };
  }

  /** A folder of the vault, made when it is not there yet. */
  ensureFolder(folder: string): string {
    const dir = resolve(this.root, folder);
    // Checked before and after creating it: the write folder (or a parent) must not link out of the vault.
    if (outside(this.realRoot, realAncestor(dir))) return fail('The write folder links outside the vault.');
    mkdirSync(dir, { recursive: true });
    if (outside(this.realRoot, realpathSync.native(dir))) return fail('The write folder links outside the vault.');
    return dir;
  }

  /** Where a file with this name can go without overwriting another: a taken name gets " 2", " 3" and so on. */
  freePath(folder: string, name: string, extension: string): { abs: string; rel: string } {
    this.ensureFolder(folder);
    for (let n = 1; n < 1000; n++) {
      const file = this.resolveFile(`${folder ? `${folder}/` : ''}${n === 1 ? name : `${name} ${n}`}${extension}`);
      if (!existsSync(file.abs)) return file;
    }
    return fail('Too many files with that name.');
  }

  tasks(rawPath: unknown): VaultTask[] {
    return this.read(rawPath).content.split(/\r?\n/).flatMap((text, index) => {
      const match = TASK_LINE.exec(text);
      return match ? [{ line: index + 1, text: match[4].trim(), done: match[2] !== ' ' }] : [];
    });
  }

  /** Ticks the first open task with exactly this text (task sync write-back). Returns false when none matched. */
  completeTask(rawPath: unknown, text: string): boolean {
    const { abs, rel } = this.resolveNote(rawPath);
    if (!existsSync(abs)) return fail('That note does not exist.');
    const content = readFileSync(abs, 'utf8');
    const newline = content.includes('\r\n') ? '\r\n' : '\n';
    const lines = content.split(/\r?\n/);
    const index = lines.findIndex((line) => { const match = TASK_LINE.exec(line); return !!match && match[2] === ' ' && match[4].trim() === text; });
    if (index < 0) return false;
    const updated = lines.map((line, i) => (i === index ? line.replace(TASK_LINE, (_all, open: string, _mark: string, close: string, rest: string) => `${open}x${close}${rest}`) : line));
    writeFileSync(abs, updated.join(newline), 'utf8');
    this.index.delete(rel);
    return true;
  }
}
