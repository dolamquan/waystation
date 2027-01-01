import { constants, existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { copyFile, cp, lstat, mkdir, readdir, readlink, rename, rm, unlink, utimes } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { htmlToText, isPdf } from '../research/extract.ts';
import { isSameFolder } from './obsidianApp.ts';
import { type Vault, VaultError } from './vault.ts';

/** Making vaults, putting files in them, and moving files or whole vaults somewhere else. Nothing here overwrites a file. */

export const PAPERS_FOLDER = 'Papers';
export const NOTES_FOLDER = 'Notes';
const MAX_FILE_BYTES = 40 * 1024 * 1024;
const MAX_NAME = 120;
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

const fail = (message: string): never => { throw new VaultError(message); };
const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

/** A name that works as a file name on every system, and inside a `[[link]]`. */
export function safeName(raw: unknown, fallback = 'Untitled'): string {
  const name = typeof raw === 'string' ? raw.replace(/[\\/:*?"<>|#^[\]~\0-\x1f]+/g, ' ').replace(/\s+/g, ' ').slice(0, MAX_NAME).replace(/^[. ]+|[. ]+$/g, '') : '';
  return !name || RESERVED.test(name) ? fallback : name;
}

const HOME_NOTE = (name: string): string => `# ${name}

- **${PAPERS_FOLDER}** holds papers, each with a note of its details.
- **${NOTES_FOLDER}** holds notes of your own.
- **Research** appears when a research project in Waystation keeps its notes here.
`;

/** Makes an empty vault that Obsidian can open as it is. */
export function createVaultFolder(rawParent: unknown, rawName: unknown): string {
  if (typeof rawParent !== 'string' || !isAbsolute(rawParent.trim())) return fail('Choose the folder the vault goes in.');
  const parent = resolve(rawParent.trim());
  if (!existsSync(parent) || !lstatSync(parent).isDirectory()) return fail('That folder does not exist.');
  const name = safeName(rawName, '') || fail('Give the vault a name.');
  const path = join(parent, name);
  if (existsSync(path) && readdirSync(path).length) return fail(`There already is a folder named "${name}" there. Connect it as an existing vault, or choose another name.`);
  for (const folder of ['.obsidian', PAPERS_FOLDER, NOTES_FOLDER]) mkdirSync(join(path, folder), { recursive: true });
  writeFileSync(join(path, 'Home.md'), HOME_NOTE(name), { encoding: 'utf8', flag: 'wx' });
  return path;
}

export interface UploadedFile { readonly name: string; readonly bytes: Buffer }

export function uploadedFile(raw: unknown): UploadedFile {
  const body = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const bytes = typeof body.data === 'string' ? Buffer.from(body.data, 'base64') : Buffer.alloc(0);
  if (!bytes.length) return fail('That file is empty.');
  if (bytes.length > MAX_FILE_BYTES) return fail('Add files up to 40 MB.');
  return { name: typeof body.name === 'string' ? body.name : 'Untitled', bytes };
}

/** Adds a paper or a note. Web pages and plain text become Markdown, which is all Obsidian shows. */
export function addFile(vault: Vault, { name, bytes }: UploadedFile, folder?: string): { path: string } {
  const base = safeName(name.slice(0, name.length - extname(name).length));
  if (isPdf(bytes)) return vault.createFile(folder ?? PAPERS_FOLDER, base, '.pdf', bytes);
  if (bytes.includes(0) || !/\.(md|markdown|txt|html?|csv)$/i.test(name)) return fail('Add a PDF, Markdown, HTML or plain text file.');
  const text = bytes.toString('utf8');
  const isTable = /\.csv$/i.test(name);
  return vault.createFile(folder ?? NOTES_FOLDER, base, '.md', Buffer.from(/\.html?$/i.test(name) ? htmlToText(text).text : isTable ? `\`\`\`csv\n${text}\n\`\`\`\n` : text));
}

/** Moves one file, also between drives. The original goes only once the copy is complete. */
export async function moveOneFile(from: string, to: string): Promise<void> {
  const { atime, mtime } = await lstat(from);
  await copyFile(from, to, constants.COPYFILE_EXCL);
  await utimes(to, atime, mtime);
  await unlink(from).catch(async (error: unknown) => { await unlink(to); throw error; });
}

/** Moves a paper or note to a folder of the same or another vault. A taken name gets " 2", " 3" and so on. */
export async function moveFile(from: Vault, rawPath: unknown, to: Vault, folder: string): Promise<{ path: string }> {
  const file = from.resolveFile(rawPath);
  if (!existsSync(file.abs)) return fail('That file no longer exists.');
  const extension = extname(file.abs);
  if (from.root === to.root && dirname(file.rel).replace(/^\.$/, '') === folder) return { path: file.rel };
  const target = to.freePath(folder, basename(file.abs, extension), extension);
  try { await moveOneFile(file.abs, target.abs); }
  catch (error) { return fail(codeOf(error) === 'EBUSY' || codeOf(error) === 'EPERM' ? 'That file is open in another program. Close it there and try again.' : `The file could not be moved: ${(error as Error).message}`); }
  return { path: target.rel };
}

/** Every entry under a folder with its size, to compare a copy with its original. */
async function contentsOf(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const kind = entry.isSymbolicLink() ? `link ${await readlink(path)}` : entry.isDirectory() ? 'folder' : String((await lstat(path)).size);
      out.push(`${relative(root, path)}\n${kind}`);
      if (entry.isDirectory()) await walk(path);
    }
  };
  await walk(root);
  return out.sort();
}

/** False when some of the original could not be removed. The copy is complete by then, so the move still counts. */
async function copyThenRemove(from: string, to: string): Promise<boolean> {
  await mkdir(to);
  try {
    // Node 24 rejects an existing destination with errorOnExist, even for the directory we just reserved.
    for (const entry of await readdir(from)) {
      await cp(join(from, entry), join(to, entry), { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    }
    if ((await contentsOf(from)).join('\n') !== (await contentsOf(to)).join('\n')) fail('The copy did not match the original, so the vault stays where it was.');
  } catch (error) {
    // `to` was made here a moment ago, so it holds nothing but the unfinished copy.
    await rm(to, { recursive: true, force: true });
    throw error;
  }
  return rm(from, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).then(() => true, (error: Error) => { console.error('[vaults] part of the old folder is still there:', error.message); return false; });
}

/** Moves a vault's folder into another folder, also between drives. `isLeftover`: files of the old folder could not be removed. */
export async function moveVaultFolder(path: string, rawParent: unknown): Promise<{ readonly path: string; readonly isLeftover: boolean }> {
  if (typeof rawParent !== 'string' || !isAbsolute(rawParent.trim())) return fail('Choose the folder to move the vault to.');
  const parent = resolve(rawParent.trim());
  if (!existsSync(parent) || !lstatSync(parent).isDirectory()) return fail('That folder does not exist.');
  const rel = relative(path, parent);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return fail('A vault cannot move into itself.');
  const target = join(parent, basename(path));
  if (isSameFolder(target, path)) return fail('The vault is already in that folder.');
  if (existsSync(target)) return fail(`There already is a "${basename(path)}" in that folder.`);
  try { await rename(path, target); }
  catch (error) {
    if (codeOf(error) === 'EXDEV') return { path: target, isLeftover: !await copyThenRemove(path, target) };
    else if (codeOf(error) === 'EPERM' || codeOf(error) === 'EBUSY' || codeOf(error) === 'EACCES') return fail('Another program is using the vault. Close Obsidian and any open files from it, then try again.');
    else throw error;
  }
  return { path: target, isLeftover: false };
}
