import type { LaunchLoadout, ScopedLoadout } from '../../../daemon/library/types.ts';

const SCOPED_KEYS = ['skillIds', 'docIds'] as const;

/**
 * Moves a selection from one folder's scoped items to another's: drops those that no longer apply, adds the new
 * ones. An item in both is left as the operator has it, so something they unticked stays unticked.
 */
export function applyScoped(loadout: LaunchLoadout, previous: ScopedLoadout, next: ScopedLoadout): LaunchLoadout {
  return SCOPED_KEYS.reduce<LaunchLoadout>((acc, key) => {
    const before = previous[key] ?? [];
    const after = next[key] ?? [];
    const kept = (acc[key] ?? []).filter((id) => !before.includes(id) || after.includes(id));
    const added = after.filter((id) => !before.includes(id) && !kept.includes(id));
    const { [key]: _old, ...rest } = acc;
    const ids = [...kept, ...added];
    return ids.length ? { ...rest, [key]: ids } : rest;
  }, loadout);
}
