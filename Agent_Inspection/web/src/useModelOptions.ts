import { useEffect, useState } from 'react';
import { request } from './api.ts';
import { MODEL_SUGGESTIONS, type ModelOption, type Vendor } from './models.ts';

/** Vendors whose signed-in account reports its own models, so new ones appear without a Waystation update. */
const LIVE: Readonly<Partial<Record<Vendor, string>>> = { claude: '/api/providers/claude/models', copilot: '/api/providers/copilot' };
/** The last list read, shown at once the next time a menu opens. */
const latest = new Map<Vendor, readonly ModelOption[]>();

/** The models to offer for a vendor: its live list, or the built-in one until that arrives (or when it cannot be read). */
export function useModelOptions(vendor: Vendor): readonly ModelOption[] {
  const [, redraw] = useState(0);
  useEffect(() => {
    const path = LIVE[vendor];
    if (!path) return undefined;
    let active = true;
    const load = () => request<{ models: readonly ModelOption[] }>('GET', path).then(({ models }) => {
      if (models.length) latest.set(vendor, models); else latest.delete(vendor);
      if (active) redraw((count) => count + 1);
    }, () => undefined);
    void load();
    window.addEventListener('waystation:providers-changed', load);
    return () => { active = false; window.removeEventListener('waystation:providers-changed', load); };
  }, [vendor]);
  return latest.get(vendor) ?? MODEL_SUGGESTIONS[vendor] ?? [];
}
