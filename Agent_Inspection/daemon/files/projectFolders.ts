import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { TowerStore } from '../store/db.ts';
import { FolderFileError, folderRoot } from './folderFiles.ts';

/** A project folder the person opened in Waystation. It gets a workspace tab even before any agent runs there. */
export interface ProjectFolder {
  readonly id: string;
  readonly path: string;
  readonly openedAt: number;
}

export interface OpenedFolder extends ProjectFolder {
  /** True when this call made the directory on disk. */
  readonly created: boolean;
}

export class ProjectFolderError extends Error {}

const MAX_NAME_CHARS = 120;
const UNC_PATH = /^[\\/]{2}/;
const RESERVED_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
// Windows-forbidden characters, control characters and the NTFS stream separator.
const FORBIDDEN_CHARS = /[<>:"/\\|?*\u0000-\u001f]/;

/** A single new folder name that is safe on Windows: no separators, wildcards, device names or trailing dots. */
export function validFolderName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name) throw new ProjectFolderError('Enter a name for the new folder.');
  if (name.length > MAX_NAME_CHARS) throw new ProjectFolderError(`Folder names can be at most ${MAX_NAME_CHARS} characters.`);
  if (name === '.' || name === '..' || FORBIDDEN_CHARS.test(name) || /[. ]$/.test(name) || RESERVED_NAME.test(name)) {
    throw new ProjectFolderError('That folder name is not allowed. Avoid \\ / : * ? " < > |, a trailing dot, and names like CON or NUL.');
  }
  return name;
}

/** Network paths are refused before touching them, so the daemon never opens an SMB connection on request. */
function localFolder(raw: unknown): string {
  if (typeof raw === 'string' && UNC_PATH.test(raw.trim())) throw new ProjectFolderError('Network folders are not supported. Choose a folder on this computer.');
  try {
    return folderRoot(typeof raw === 'string' ? raw.trim() : raw);
  } catch (error) {
    if (error instanceof FolderFileError) throw new ProjectFolderError(error.message);
    throw error;
  }
}

/** Same folder, same id: case and separators do not matter on Windows. */
const folderId = (path: string): string =>
  createHash('sha256').update(process.platform === 'win32' ? path.toLowerCase() : path).digest('hex').slice(0, 24);

/** The folders opened from Waystation, kept in the daemon store so every window sees them. */
export class ProjectFolders {
  constructor(private readonly store: TowerStore) {}

  list(): ProjectFolder[] {
    return this.store.loadRecords<ProjectFolder>('project_folders');
  }

  /** Opens `{ path }`, or creates `{ parent, name }` as a new empty folder and opens that. */
  open(body: Readonly<Record<string, unknown>>): OpenedFolder {
    const creating = body.parent !== undefined || body.name !== undefined;
    const path = creating ? this.create(body.parent, body.name) : localFolder(body.path);
    const id = folderId(path);
    const folder: ProjectFolder = this.store.loadRecord<ProjectFolder>('project_folders', id) ?? { id, path, openedAt: Date.now() };
    this.store.saveRecord('project_folders', folder);
    return { ...folder, created: creating };
  }

  /** Removes the folder from Waystation's list. Nothing on disk changes. */
  forget(id: string): boolean {
    return this.store.deleteRecord('project_folders', id);
  }

  private create(parentRaw: unknown, nameRaw: unknown): string {
    const parent = localFolder(parentRaw);
    const target = join(parent, validFolderName(nameRaw));
    if (existsSync(target)) throw new ProjectFolderError('Something with that name already exists there. Choose another name, or open the existing folder.');
    mkdirSync(target);
    return realpathSync.native(target);
  }
}
