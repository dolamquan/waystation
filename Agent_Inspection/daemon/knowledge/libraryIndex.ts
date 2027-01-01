import { mkdirSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { STOP_WORDS } from '../../shared/evidence.ts';
import { splitPages } from '../../shared/research.ts';
import type { PassageHit, VaultFile } from '../../shared/vaults.ts';
import { pdfToText } from '../research/extract.ts';

/**
 * A ranked full-text index (SQLite FTS5) over folders of notes and papers, so that one search returns the best passages
 * with their page numbers instead of an agent opening file after file. It holds nothing that is not in the files: its
 * database can be deleted at any time and is rebuilt. A folder is compared with the index before a search and only what
 * changed is read again. PDFs take seconds each, so their text is read in the background.
 */

export interface IndexedFolder {
  /** Keeps folders apart: `vault:<id>` or `project:<id>`. */
  readonly scope: string;
  readonly root: string;
}
export interface IndexHit extends PassageHit { readonly scope: string }
export interface SearchOptions {
  readonly limit?: number;
  /** The last word may be unfinished, as while typing. */
  readonly prefix?: boolean;
}

const PASSAGE_CHARS = 1100;
const MAX_FILES = 20_000;
const MAX_NOTE_BYTES = 1024 * 1024;
const MAX_PDF_BYTES = 40 * 1024 * 1024;
const MAX_PASSAGES_PER_FILE = 4000;
/** A folder checked this recently is searched as it is. */
const FRESH_MS = 4000;
const BATCH = 40;
/** How many of the best matches are weighed again by how many of the words they contain. */
const CANDIDATES = 80;
const MAX_PER_FILE = 3;
const MAX_LIMIT = 50;
const MAX_QUERY_WORDS = 24;

interface Passage { readonly heading: string; readonly page?: number; readonly text: string }
type State = 'ready' | 'pending' | 'failed';
interface Found { readonly path: string; readonly mtime: number; readonly size: number }
interface FileRow extends Found { readonly id: number; readonly state: State }

const pause = () => new Promise<void>((resolve) => { setImmediate(resolve); });
const titleOf = (path: string): string => basename(path, extname(path));
const isPdfPath = (path: string): boolean => /\.pdf$/i.test(path);

/** Cuts text into passages at blank lines, and at sentences or spaces when a paragraph is too long. */
function pieces(text: string): string[] {
  const out: string[] = [];
  let current = '';
  const push = () => { if (current.trim()) out.push(current.trim()); current = ''; };
  for (const part of text.split(/\n\s*\n/)) {
    if (current && current.length + part.length > PASSAGE_CHARS) push();
    let rest = part;
    while (rest.length > PASSAGE_CHARS) {
      push();
      const window = rest.slice(0, PASSAGE_CHARS);
      const sentence = Math.max(window.lastIndexOf('. '), window.lastIndexOf('? '), window.lastIndexOf('! '), window.lastIndexOf('.\n'));
      const space = Math.max(window.lastIndexOf(' '), window.lastIndexOf('\n'));
      const cut = sentence > PASSAGE_CHARS / 2 ? sentence + 1 : space > 0 ? space : PASSAGE_CHARS;
      out.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut);
    }
    current += `${current ? '\n\n' : ''}${rest}`;
  }
  push();
  return out;
}

/** Passages of a note or an extracted paper, each with the heading or page it is under. */
export function passagesFrom(text: string): Passage[] {
  return splitPages(text.replace(/\r\n?/g, '\n')).flatMap(({ page, text: body }) => {
    const out: Passage[] = [];
    let heading = '';
    let lines: string[] = [];
    let isCode = false;
    const flush = () => { for (const piece of pieces(lines.join('\n'))) out.push({ heading, ...(page ? { page } : {}), text: piece }); lines = []; };
    for (const line of body.split('\n')) {
      if (/^(```|~~~)/.test(line)) isCode = !isCode;
      const found = isCode ? null : /^#{1,6}[ \t]+(\S.*)$/.exec(line);
      if (found) { flush(); heading = found[1]!.trim().slice(0, 200); }
      lines.push(line);
    }
    flush();
    return out;
  }).slice(0, MAX_PASSAGES_PER_FILE);
}

function wordsIn(query: string): string[] {
  const words = query.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const content = words.filter((word) => !STOP_WORDS.has(word));
  return [...new Set(content.length ? content : words)].slice(0, MAX_QUERY_WORDS);
}

async function filesUnder(root: string, accept: (path: string) => boolean): Promise<Found[]> {
  const found: Found[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      // A folder that cannot be opened hides only itself; the root not opening is the caller's business.
      if (!rel) throw error;
      return [];
    });
    for (const entry of entries) {
      if (found.length >= MAX_FILES) return;
      // Links are not followed: they could lead out of the folder.
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.isSymbolicLink()) continue;
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(join(dir, entry.name), path);
      else if (entry.isFile() && accept(path)) {
        const info = await stat(join(dir, entry.name)).catch(() => undefined);
        if (info) found.push({ path, mtime: info.mtimeMs, size: info.size });
      }
    }
  };
  await walk(root, '');
  return found;
}

export class LibraryIndex {
  private readonly db: DatabaseSync;
  private readonly checkedAt = new Map<string, number>();
  private readonly syncing = new Map<string, Promise<void>>();
  private readonly folders = new Map<string, IndexedFolder>();
  private reading?: Promise<void>;
  private isClosed = false;

  constructor(path: string, private readonly readPdf: (bytes: Uint8Array) => Promise<{ text: string }> = pdfToText) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS files (id INTEGER PRIMARY KEY, scope TEXT NOT NULL, path TEXT NOT NULL, mtime REAL NOT NULL, size INTEGER NOT NULL, state TEXT NOT NULL, UNIQUE (scope, path));
      CREATE TABLE IF NOT EXISTS passages (id INTEGER PRIMARY KEY, file INTEGER NOT NULL, page INTEGER, heading TEXT NOT NULL, text TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS passages_file ON passages (file, id);
      CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5 (title, heading, text, content='', contentless_delete=1, tokenize='porter unicode61 remove_diacritics 2');`);
  }

  private transaction(work: () => void): void {
    this.db.exec('BEGIN');
    try { work(); this.db.exec('COMMIT'); } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  private clear(fileId: number): void {
    this.db.prepare('DELETE FROM words WHERE rowid IN (SELECT id FROM passages WHERE file = ?)').run(fileId);
    this.db.prepare('DELETE FROM passages WHERE file = ?').run(fileId);
  }

  private write(scope: string, file: Found, state: State, text: string): void {
    const { id } = this.db.prepare(`INSERT INTO files (scope, path, mtime, size, state) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (scope, path) DO UPDATE SET mtime = excluded.mtime, size = excluded.size, state = excluded.state RETURNING id`)
      .get(scope, file.path, file.mtime, file.size, state) as { id: number };
    this.clear(id);
    const passage = this.db.prepare('INSERT INTO passages (file, page, heading, text) VALUES (?, ?, ?, ?)');
    const words = this.db.prepare('INSERT INTO words (rowid, title, heading, text) VALUES (?, ?, ?, ?)');
    const title = titleOf(file.path);
    const passages = passagesFrom(text);
    // The name alone still finds a note without text, or a paper that is waiting to be read.
    for (const item of passages.length ? passages : [{ heading: '', page: undefined, text: '' }]) {
      const { lastInsertRowid } = passage.run(id, item.page ?? null, item.heading, item.text);
      words.run(lastInsertRowid, title, item.heading, item.text);
    }
  }

  private rows(scope: string): FileRow[] {
    return this.db.prepare('SELECT id, path, mtime, size, state FROM files WHERE scope = ?').all(scope) as unknown as FileRow[];
  }

  /** Brings the index up to date with a folder. Notes are ready when this resolves; new PDFs follow in the background. */
  sync(folder: IndexedFolder, force = false): Promise<void> {
    this.folders.set(folder.scope, folder);
    const running = this.syncing.get(folder.scope);
    if (running) return running;
    if (!force && Date.now() - (this.checkedAt.get(folder.scope) ?? 0) < FRESH_MS) return Promise.resolve();
    // Noted before reading, so a file written meanwhile (`touch`) is not taken for one already seen.
    this.checkedAt.set(folder.scope, Date.now());
    const work = this.compare(folder).catch((error: unknown) => { this.checkedAt.delete(folder.scope); throw error; }).finally(() => this.syncing.delete(folder.scope));
    this.syncing.set(folder.scope, work);
    return work;
  }

  private async compare({ scope, root }: IndexedFolder): Promise<void> {
    // A project's PDFs are already there as text, with page marks, and its SOURCES.md only repeats their titles.
    const isProject = scope.startsWith('project:');
    const found = await filesUnder(root, (path) => (isProject ? /^(sources|notes)\/[^/]+\.md$/i.test(path) : /\.(md|pdf)$/i.test(path)));
    if (this.isClosed) return;
    const known = new Map(this.rows(scope).map((row) => [row.path, row]));
    const changed = found.filter((file) => { const row = known.get(file.path); return !row || row.mtime !== file.mtime || row.size !== file.size; });
    const present = new Set(found.map((file) => file.path));
    const gone = [...known.values()].filter((row) => !present.has(row.path));
    if (gone.length) this.transaction(() => { for (const row of gone) this.remove(row.id); });
    for (let i = 0; i < changed.length; i += BATCH) {
      const batch = await Promise.all(changed.slice(i, i + BATCH).map(async (file) => {
        if (isPdfPath(file.path)) return { file, state: file.size > MAX_PDF_BYTES ? 'failed' as const : 'pending' as const, text: '' };
        const text = await readFile(join(root, file.path)).then((bytes) => bytes.subarray(0, MAX_NOTE_BYTES).toString('utf8'), () => undefined);
        return text === undefined ? undefined : { file, state: 'ready' as const, text };
      }));
      if (this.isClosed) return;
      this.transaction(() => { for (const item of batch) if (item) this.write(scope, item.file, item.state, item.text); });
      await pause();
    }
    this.readPending();
  }

  private remove(fileId: number): void {
    this.clear(fileId);
    this.db.prepare('DELETE FROM files WHERE id = ?').run(fileId);
  }

  private readPending(): void {
    if (this.isClosed) return;
    this.reading ??= this.readPdfs().catch((error: Error) => console.error('[library] reading papers stopped:', error.message)).finally(() => { this.reading = undefined; });
  }

  /** One paper at a time, so the rest of Waystation stays responsive. */
  private async readPdfs(): Promise<void> {
    while (!this.isClosed) {
      const scopes = [...this.folders.keys()];
      const next = scopes.length ? this.db.prepare(`SELECT scope, path, mtime, size FROM files WHERE state = 'pending' AND scope IN (${scopes.map(() => '?').join(',')}) ORDER BY mtime DESC LIMIT 1`)
        .get(...scopes) as (Found & { scope: string }) | undefined : undefined;
      if (!next) return;
      const { root } = this.folders.get(next.scope)!;
      const text = await readFile(join(root, next.path)).then((bytes) => this.readPdf(bytes)).then((result) => result.text, () => undefined);
      if (this.isClosed) return;
      // Removed or replaced while it was being read: the next comparison sorts that out.
      const still = this.db.prepare('SELECT mtime FROM files WHERE scope = ? AND path = ?').get(next.scope, next.path) as { mtime: number } | undefined;
      if (still?.mtime === next.mtime) this.transaction(() => this.write(next.scope, next, text === undefined ? 'failed' : 'ready', text ?? ''));
      await pause();
    }
  }

  /** Resolves when no paper is waiting to be read. */
  async settled(): Promise<void> { while (this.reading) await this.reading; }

  /** The best passages for a question or a few words, best first. */
  async search(folders: readonly IndexedFolder[], query: string, { limit = 8, prefix = false }: SearchOptions = {}): Promise<IndexHit[]> {
    const words = wordsIn(query);
    if (!words.length || !folders.length) return [];
    // One folder that cannot be read (an unplugged drive) must not hide what the others have.
    await Promise.all(folders.map((folder) => this.sync(folder).catch((error: Error) => console.error(`[library] ${folder.scope} could not be read:`, error.message))));
    if (this.isClosed) return [];
    const match = words.map((word, i) => `"${word}"${prefix && i === words.length - 1 ? '*' : ''}`).join(' OR ');
    const rows = this.db.prepare(`SELECT files.scope, files.path, passages.page, passages.heading, passages.text, bm25(words, 5.0, 2.5, 1.0) AS rank
      FROM words JOIN passages ON passages.id = words.rowid JOIN files ON files.id = passages.file
      WHERE words MATCH ? AND files.scope IN (${folders.map(() => '?').join(',')}) ORDER BY rank LIMIT ${CANDIDATES}`)
      .all(match, ...folders.map((folder) => folder.scope)) as { scope: string; path: string; page: number | null; heading: string; text: string; rank: number }[];
    const scored = rows.map((row) => {
      const all = `${titleOf(row.path)} ${row.heading} ${row.text}`.toLowerCase();
      // Roughly by stem: "training" in the question counts for "trained" in the text.
      const covered = words.filter((word) => all.includes(word.length > 5 ? word.slice(0, -3) : word)).length / words.length;
      return { row, score: -row.rank * (0.4 + covered) };
    }).sort((a, b) => b.score - a.score);
    const perFile = new Map<string, number>();
    const hits: IndexHit[] = [];
    for (const { row } of scored) {
      const key = `${row.scope}\n${row.path}`;
      const count = perFile.get(key) ?? 0;
      if (count >= MAX_PER_FILE) continue;
      perFile.set(key, count + 1);
      hits.push({ scope: row.scope, path: row.path, title: titleOf(row.path), text: row.text, ...(row.page ? { page: row.page } : {}), ...(row.heading ? { heading: row.heading } : {}) });
      if (hits.length >= Math.min(MAX_LIMIT, Math.max(1, limit))) break;
    }
    return hits;
  }

  /** A file's text as it was read, one page or all of it. Undefined when it has not been read. */
  textOf(scope: string, path: string, page?: number): string | undefined {
    const file = this.db.prepare('SELECT id, state FROM files WHERE scope = ? AND path = ?').get(scope, path) as { id: number; state: State } | undefined;
    if (file?.state !== 'ready') return undefined;
    const rows = this.db.prepare(`SELECT page, text FROM passages WHERE file = ? ${page ? 'AND page = ?' : ''} ORDER BY id`).all(file.id, ...(page ? [page] : [])) as { page: number | null; text: string }[];
    return rows.map((row, i) => (row.page && row.page !== rows[i - 1]?.page ? `[page ${row.page}]\n${row.text}` : row.text)).join('\n\n');
  }

  files(scope: string): VaultFile[] {
    return this.rows(scope).map((row): VaultFile => ({ path: row.path, title: titleOf(row.path), kind: isPdfPath(row.path) ? 'pdf' : 'note', modifiedAt: row.mtime }))
      .sort((a, b) => b.modifiedAt - a.modifiedAt);
  }

  counts(scope: string): { readonly notes: number; readonly papers: number; readonly pending: number } {
    const rows = this.rows(scope);
    const papers = rows.filter((row) => isPdfPath(row.path)).length;
    return { notes: rows.length - papers, papers, pending: rows.filter((row) => row.state === 'pending').length };
  }

  /** Looks at the folder again at the next search. Call after writing there. */
  touch(scope: string): void { this.checkedAt.delete(scope); }

  forget(scope: string): void {
    this.folders.delete(scope); this.checkedAt.delete(scope);
    this.transaction(() => { for (const row of this.rows(scope)) this.remove(row.id); });
  }

  close(): void { if (!this.isClosed) { this.isClosed = true; this.db.close(); } }
}
