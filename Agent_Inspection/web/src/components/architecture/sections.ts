/**
 * Section visibility for the Architecture workspace. The default view keeps the
 * design → run → activity path; release, evaluation and access tooling is "advanced".
 */
export const ADVANCED_SECTIONS: ReadonlySet<string> = new Set(['evaluation', 'sandboxes', 'agents', 'environments', 'app-access']);
export const ADVANCED_PREFERENCE_KEY = 'waystation-architecture-advanced';

export interface SectionGroup<S extends string> {
  readonly id: string;
  readonly label: string;
  readonly surfaces: readonly (readonly [S, string])[];
}

export interface SectionVisibility {
  readonly advanced: boolean;
  readonly hosted: boolean;
  /** The open section always stays visible so turning advanced off never strands the user. */
  readonly current: string;
}

export function visibleSections<S extends string>(groups: readonly SectionGroup<S>[], { advanced, hosted, current }: SectionVisibility): SectionGroup<S>[] {
  const shown = (value: string) => !(hosted && value === 'app-access') && (advanced || value === current || !ADVANCED_SECTIONS.has(value));
  return groups
    .map(group => ({ ...group, surfaces: group.surfaces.filter(([value]) => shown(value)) }))
    .filter(group => group.surfaces.length > 0);
}
