import { useCallback, useEffect, useRef } from 'react';
import type { LaunchLoadout } from './loadoutApi.ts';
import { applyScoped } from './scopedLoadout.ts';
import { scopesApi, type ScopedLoadout } from './scopesApi.ts';

const TYPING_PAUSE_MS = 300;

type Update = (loadout: LaunchLoadout) => LaunchLoadout;

interface ScopedDefaults {
  /** Adds the current folder's items to a fresh selection, e.g. a template or a new team member. */
  readonly addTo: Update;
  /** Waits for the submitted folder's items. Apply the result to the loadout being submitted. */
  readonly settle: () => Promise<Update>;
}

/**
 * Keeps a launch form's loadout in step with the skills and docs scoped to its project folder.
 * `onUpdate` receives the change to apply; it must be a functional state update.
 */
export function useScopedDefaults(cwd: string, onUpdate: (update: Update) => void, enabled = true): ScopedDefaults {
  const folder = cwd.trim();
  const latest = useRef({ folder, onUpdate });
  useEffect(() => { latest.current = { folder, onUpdate }; });
  const applied = useRef<{ readonly folder?: string; readonly items: ScopedLoadout }>({ items: {} });

  const load = useCallback(async (target: string) => {
    if (applied.current.folder === target) return;
    const { loadout: next } = await scopesApi.defaults(target);
    // The folder changed meanwhile, or another request for it finished first.
    if (latest.current.folder !== target || applied.current.folder === target) return;
    const previous = applied.current.items;
    applied.current = { folder: target, items: next };
    latest.current.onUpdate((loadout) => applyScoped(loadout, previous, next));
  }, []);

  useEffect(() => {
    if (!enabled) return undefined;
    // A failure here is not final: `settle` asks again on submit and reports it.
    const timer = setTimeout(() => { load(folder).catch(() => undefined); }, TYPING_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [folder, enabled, load]);

  const addTo = useCallback<Update>((loadout) => applyScoped(loadout, {}, applied.current.items), []);

  const settle = useCallback(async (): Promise<Update> => {
    if (!enabled) return (loadout) => loadout;
    const before = applied.current.items;
    await load(latest.current.folder);
    const after = applied.current.items;
    return (loadout) => applyScoped(loadout, before, after);
  }, [enabled, load]);

  return { addTo, settle };
}
