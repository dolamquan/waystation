import { useEffect, useSyncExternalStore } from 'react';
import { request } from './api.ts';

/** A folder opened from Waystation: it has a workspace tab even before any agent runs there. */
export interface ProjectFolder {
  readonly id: string;
  readonly path: string;
  readonly openedAt: number;
}

export type OpenFolderRequest = { readonly path: string } | { readonly parent: string; readonly name: string };

const enc = encodeURIComponent;

export const projectFolderApi = {
  list: () => request<{ folders: ProjectFolder[] }>('GET', '/api/project-folders'),
  open: (body: OpenFolderRequest) => request<{ ok: true; folder: ProjectFolder & { created: boolean } }>('POST', '/api/project-folders', body),
  forget: (id: string) => request<{ ok: true; removed: boolean }>('POST', `/api/project-folders/${enc(id)}/forget`),
};

// One shared list, so the Station tabs and the console board agree without each fetching on their own.
let folders: readonly ProjectFolder[] = [];
let loaded = false;
const listeners = new Set<() => void>();

function publish(next: readonly ProjectFolder[]): void {
  folders = next;
  for (const listener of listeners) listener();
}

export async function refreshProjectFolders(): Promise<void> {
  const { folders: next } = await projectFolderApi.list();
  loaded = true;
  publish(next);
}

/** Opens (or creates) a folder and adds it to the shared list. Returns the opened folder. */
export async function openProjectFolder(body: OpenFolderRequest): Promise<ProjectFolder & { created: boolean }> {
  const { folder } = await projectFolderApi.open(body);
  publish([...folders.filter((existing) => existing.id !== folder.id), folder]);
  return folder;
}

/** Drops a folder from Waystation's list. The folder on disk is untouched. */
export async function forgetProjectFolder(id: string): Promise<void> {
  await projectFolderApi.forget(id);
  publish(folders.filter((existing) => existing.id !== id));
}

/** The shared list as it is now (both views read this through useProjectFolders). */
export const projectFoldersSnapshot = (): readonly ProjectFolder[] => folders;

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** The opened folders. Loads once; a failed load leaves the list empty, which only hides empty tabs. */
export function useProjectFolders(): readonly ProjectFolder[] {
  useEffect(() => {
    if (!loaded) refreshProjectFolders().catch(() => { /* Older daemon or offline: tabs still come from sessions. */ });
  }, []);
  return useSyncExternalStore(subscribe, () => folders);
}
