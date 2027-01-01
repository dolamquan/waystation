import { useCallback, useSyncExternalStore } from 'react';
import type { StationOffice } from './stationOffices.ts';

/** Which working-folder tabs the person has closed in the Station strip. */
const STORAGE_KEY = 'waystation.closedOffices';

export function parseClosedOffices(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter((key): key is string => typeof key === 'string' && key.length > 0))];
  } catch {
    return [];
  }
}

export function splitOffices(offices: readonly StationOffice[], closedKeys: readonly string[]): { open: StationOffice[]; closed: StationOffice[] } {
  const closedSet = new Set(closedKeys);
  return {
    open: offices.filter(office => !closedSet.has(office.key)),
    closed: offices.filter(office => closedSet.has(office.key)),
  };
}

export const closeOffice = (closedKeys: readonly string[], key: string): readonly string[] =>
  closedKeys.includes(key) ? closedKeys : [...closedKeys, key];

export const openOffice = (closedKeys: readonly string[], key: string): readonly string[] =>
  closedKeys.filter(closed => closed !== key);

/** Offices with no sessions in them: the ones worth tidying away. */
export const idleOfficeKeys = (offices: readonly StationOffice[]): string[] =>
  offices.filter(office => office.agents.length === 0).map(office => office.key);

function readSaved(): readonly string[] {
  try { return parseClosedOffices(localStorage.getItem(STORAGE_KEY)); } catch { return []; }
}

// One shared list, so the Station tabs and the console board hide the same closed workspaces.
let closedStore: readonly string[] | undefined;
const closedListeners = new Set<() => void>();
const currentClosed = (): readonly string[] => (closedStore ??= readSaved());

/** Applies a change to the shared closed list and remembers it in this browser (storage is optional). */
export function updateClosedOffices(change: (current: readonly string[]) => readonly string[]): void {
  const current = currentClosed();
  const next = change(current);
  if (next === current) return;
  closedStore = next;
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { /* Storage blocked: the choice still applies for this visit. */ }
  for (const listener of closedListeners) listener();
}

const subscribeClosed = (listener: () => void): (() => void) => {
  closedListeners.add(listener);
  return () => closedListeners.delete(listener);
};

export interface ClosedOffices {
  readonly closedKeys: readonly string[];
  readonly close: (keys: readonly string[]) => void;
  readonly open: (key: string) => void;
}

/** Closed tabs, remembered in this browser and shared by every view that lists workspaces. */
export function useClosedOffices(): ClosedOffices {
  const closedKeys = useSyncExternalStore(subscribeClosed, currentClosed);
  const close = useCallback((keys: readonly string[]) => updateClosedOffices(current => keys.reduce(closeOffice, current)), []);
  const open = useCallback((key: string) => updateClosedOffices(current => current.includes(key) ? openOffice(current, key) : current), []);
  return { closedKeys, close, open };
}
