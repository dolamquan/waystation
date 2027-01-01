import type { LibrarySkill } from './skillsApi.ts';

export interface SkillGroup {
  readonly source: string;
  readonly skills: readonly LibrarySkill[];
}

/** What you can edit comes first, then your local skills, then plugins by name. */
const rank = (source: string): number => (source === 'waystation' ? 0 : source === 'user' ? 1 : 2);

/** Groups skills under where they came from, so the same skill shipped by several plugins stays tellable apart. */
export function groupBySource(skills: readonly LibrarySkill[]): readonly SkillGroup[] {
  const bySource = skills.reduce<ReadonlyMap<string, readonly LibrarySkill[]>>(
    (groups, skill) => new Map(groups).set(skill.source, [...(groups.get(skill.source) ?? []), skill]),
    new Map(),
  );
  return [...bySource]
    .map(([source, grouped]) => ({ source, skills: grouped }))
    .sort((a, b) => rank(a.source) - rank(b.source) || a.source.localeCompare(b.source));
}
