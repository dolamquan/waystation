import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isScanned, type ResearchMessage, type ResearchNote, type ResearchNoteSummary, type ResearchProject, type ResearchSource } from '../../shared/research.ts';
import { NOTE_PROPERTIES } from '../../shared/researchNote.ts';
import { firstLine } from '../../shared/richText.ts';
import { LibraryInputError } from '../library/types.ts';
import type { PageImage } from './extract.ts';
import { IMAGES_FOLDER, NOTES_FOLDER, VISUALS_FOLDER } from '../managed/researchGuard.ts';

/**
 * A project on disk, laid out for an agent to read with ordinary file tools:
 *   SOURCES.md          what each source is, and which file holds its text
 *   sources/S1.md|.pdf  extracted text with `[page N]` lines, and the original PDF
 *   sources/W1.md|.pdf  web pages the agent opened, kept as they were read
 *   images/I1.png       pictures from the web, and those the operator sent
 *   notes/<name>.md     notes, written by the operator and by the agent. When they are kept in an Obsidian vault this
 *                       is a link to their folder there
 *   visuals/<name>.html  charts and diagrams the agent made, shown in a sandboxed frame
 *   chat.jsonl          the conversation, so it outlives the event log
 */

export const MAX_NOTE_CHARS = 400_000;
const MAX_NOTES = 500;
const MAX_VISUAL_BYTES = 1024 * 1024;
const VISUAL_ID = /^[a-z0-9][\w-]{0,80}$/i;
const MAX_MESSAGES = 400;
const NOTE_ID = /^[^.\\/:*?"<>|\0-\x1f~][^\\/:*?"<>|\0-\x1f~]{0,119}$/;
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

const revisionOf = (content: string): string => createHash('sha256').update(content).digest('hex').slice(0, 16);

function summaryOf(id: string, content: string, updatedAt: number): ResearchNoteSummary {
  // Properties and the line that names a callout say nothing about the note.
  const lines = content.replace(NOTE_PROPERTIES, '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const heading = lines.find((line) => /^#{1,3}\s/.test(line));
  const body = lines.find((line) => line !== heading && !/^(#|---|```|\||> ?\[!)/.test(line)) ?? '';
  return { id, title: (firstLine(heading ?? '') || id).slice(0, 160), excerpt: firstLine(body).slice(0, 160), updatedAt };
}

function sourceEntry(source: ResearchSource): string {
  const details = [source.authors, source.year, source.pages ? `${source.pages} pages` : undefined].filter(Boolean).join(' · ');
  const scanned = isScanned(source) ? ` (scanned: little text was extracted, open sources/${source.id}.pdf instead)` : '';
  return [`## ${source.id}: ${source.title}`, details, source.url, `Text: sources/${source.id}.md${scanned}`].filter(Boolean).join('\n');
}

export class ProjectFiles {
  readonly notesDir: string;

  /** `vaultNotes` is where the notes are when a vault keeps them. */
  constructor(readonly root: string, private readonly vaultNotes?: string) { this.notesDir = vaultNotes ?? join(root, NOTES_FOLDER); }

  create(): void {
    for (const folder of [VISUALS_FOLDER, 'sources']) mkdirSync(join(this.root, folder), { recursive: true });
    this.prepareNotes();
  }

  /** Makes `notes/` a folder of the project, or a link to the vault. */
  prepareNotes(): void {
    const path = join(this.root, NOTES_FOLDER);
    const isLink = lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
    if (!this.vaultNotes) {
      if (isLink) unlinkSync(path);
      mkdirSync(path, { recursive: true });
      return;
    }
    if (isLink && existsSync(path) && realpathSync.native(path) === realpathSync.native(this.vaultNotes)) return;
    if (isLink) unlinkSync(path);
    else if (existsSync(path) && !readdirSync(path).length) rmdirSync(path);
    // Notes on their way to the vault are read from here until they have moved.
    else if (existsSync(path)) return;
    // A junction on Windows needs no special rights; other systems ignore the type.
    symlinkSync(this.vaultNotes, path, 'junction');
  }

  /** Throws when a link to the vault's folder cannot be made or does not work. */
  checkLink(): void {
    if (!this.vaultNotes) return;
    const probe = join(this.root, `.link-check-${Date.now()}`);
    symlinkSync(this.vaultNotes, probe, 'junction');
    try { readdirSync(probe); } finally { unlinkSync(probe); }
  }

  /** Once the notes have moved to a vault: nothing of them is left here, so the link can take the folder's place. */
  finishMove(): void {
    const path = join(this.root, NOTES_FOLDER);
    if (this.vaultNotes && existsSync(path) && !lstatSync(path).isSymbolicLink() && readdirSync(path).length) renameSync(path, join(this.root, `notes-other-${Date.now()}`));
    this.prepareNotes();
  }

  /** Retries: on Windows a folder stays locked for a moment after the agent working in it stops. */
  remove(): Promise<void> {
    // The link goes first, by itself: notes in a vault belong to the vault.
    const notes = join(this.root, NOTES_FOLDER);
    if (lstatSync(notes, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(notes);
    return rm(this.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  writeIndex(project: ResearchProject): void {
    const pages = project.webPages?.length ? `\n\n# Web pages opened earlier\n\nNot chosen by the operator. Use them only for questions that may use the web.\n\n${project.webPages.map(sourceEntry).join('\n\n')}` : '';
    const sources = `${project.sources.map(sourceEntry).join('\n\n') || 'No sources yet.'}${pages}`;
    writeFileSync(join(this.root, 'SOURCES.md'), `# ${project.title}\n\n${project.question ? `Research question: ${project.question}\n\n` : ''}${sources}\n`, 'utf8');
  }

  // ---- sources (ids come from the project record, never straight from a request) ----

  writeSource(id: string, text: string, pdf?: Uint8Array): void {
    writeFileSync(join(this.root, 'sources', `${id}.md`), text, 'utf8');
    if (pdf) writeFileSync(join(this.root, 'sources', `${id}.pdf`), pdf);
  }

  sourceText(id: string): string { return readFileSync(join(this.root, 'sources', `${id}.md`), 'utf8'); }
  sourcePdf(id: string): Buffer { return readFileSync(join(this.root, 'sources', `${id}.pdf`)); }

  removeSource(id: string): void {
    for (const type of ['md', 'pdf', 'pictures.json']) rmSync(join(this.root, 'sources', `${id}.${type}`), { force: true });
  }

  // ---- pictures ----

  /** Which pictures a web page shows, so that one can still be asked for after the page was read. */
  writePictureList(id: string, pictures: readonly PageImage[]): void {
    if (pictures.length) writeFileSync(join(this.root, 'sources', `${id}.pictures.json`), JSON.stringify(pictures), 'utf8');
  }
  pictureList(id: string): readonly PageImage[] {
    const path = join(this.root, 'sources', `${id}.pictures.json`);
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as PageImage[] : [];
  }

  writeImage(file: string, bytes: Uint8Array): void {
    mkdirSync(join(this.root, IMAGES_FOLDER), { recursive: true });
    writeFileSync(join(this.root, IMAGES_FOLDER, file), bytes, { flag: 'wx' });
  }
  image(file: string): Buffer { return readFileSync(join(this.root, IMAGES_FOLDER, file)); }

  // ---- notes ----

  private notePath(id: unknown): string {
    if (typeof id !== 'string' || !NOTE_ID.test(id) || RESERVED.test(id) || /[. ]$/.test(id)) throw new LibraryInputError('That note name is not valid.');
    return join(this.notesDir, `${id}.md`);
  }

  /** The note's path, only when it is an ordinary file (a link could point anywhere). */
  private existing(id: unknown): string {
    const path = this.notePath(id);
    if (!existsSync(path) || !lstatSync(path).isFile()) throw new LibraryInputError('That note no longer exists.');
    return path;
  }

  notes(): ResearchNoteSummary[] {
    return readdirSync(this.notesDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md') && NOTE_ID.test(entry.name.slice(0, -3)))
      .slice(0, MAX_NOTES)
      .map((entry) => {
        const path = join(this.notesDir, entry.name);
        return summaryOf(entry.name.slice(0, -3), readFileSync(path, 'utf8'), lstatSync(path).mtimeMs);
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  note(id: unknown): ResearchNote {
    const path = this.existing(id);
    const content = readFileSync(path, 'utf8');
    return { ...summaryOf(id as string, content, lstatSync(path).mtimeMs), content, revision: revisionOf(content) };
  }

  private checkContent(raw: unknown): string {
    if (typeof raw !== 'string' || raw.length > MAX_NOTE_CHARS) throw new LibraryInputError('That note is too long to save.');
    return raw;
  }

  /** Never overwrites: a taken name gets " 2", " 3" and so on. */
  createNote(rawTitle: unknown, rawContent?: unknown): ResearchNote {
    const title = typeof rawTitle === 'string' ? rawTitle.replace(/\s+/g, ' ').trim().slice(0, 100) : '';
    const base = title.replace(/[\\/:*?"<>|~\0-\x1f]+/g, ' ').replace(/\s+/g, ' ').replace(/^[. ]+|[. ]+$/g, '') || 'Untitled note';
    const content = this.checkContent(rawContent ?? `# ${title || 'Untitled note'}\n\n`);
    for (let n = RESERVED.test(base) ? 2 : 1; n <= MAX_NOTES; n += 1) {
      const id = n === 1 ? base : `${base} ${n}`;
      try {
        writeFileSync(this.notePath(id), content, { encoding: 'utf8', flag: 'wx' });
        return this.note(id);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    throw new LibraryInputError('Too many notes with that name.');
  }

  /** Refused when the agent (or another window) changed the note since `revision` was read. */
  saveNote(id: unknown, rawContent: unknown, revision: unknown): ResearchNote {
    const content = this.checkContent(rawContent);
    const current = this.note(id);
    if (current.content === content) return current;
    if (current.revision !== revision) throw new LibraryInputError('This note changed since you opened it. Load the new version, or keep yours as a copy.');
    writeFileSync(this.existing(id), content, 'utf8');
    return this.note(id);
  }

  removeNote(id: unknown): void { rmSync(this.existing(id)); }

  /** Only for the sandboxed frame: this is a page an agent wrote. */
  visual(id: string): string {
    const path = join(this.root, VISUALS_FOLDER, `${id}.html`);
    if (!VISUAL_ID.test(id) || RESERVED.test(id) || !existsSync(path) || !lstatSync(path).isFile()) throw new LibraryInputError('That visual is not in this project.');
    if (lstatSync(path).size > MAX_VISUAL_BYTES) throw new LibraryInputError('That visual is too large to show.');
    return readFileSync(path, 'utf8');
  }

  // ---- conversation ----

  appendMessage(message: ResearchMessage): void {
    appendFileSync(join(this.root, 'chat.jsonl'), `${JSON.stringify(message)}\n`, 'utf8');
  }

  messages(): ResearchMessage[] {
    const path = join(this.root, 'chat.jsonl');
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8').split('\n').filter(Boolean).slice(-MAX_MESSAGES).flatMap((line) => {
      try { return [JSON.parse(line) as ResearchMessage]; } catch { return []; }
    });
  }

  clearMessages(): void { rmSync(join(this.root, 'chat.jsonl'), { force: true }); }
}
