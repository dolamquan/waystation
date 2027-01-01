import { describe, expect, it } from 'vitest';
import { visibleSections } from '../web/src/components/architecture/sections.ts';
import { formatRunCost, runBlockedReason } from '../web/src/components/architecture/workflowInsights.ts';

const GROUPS = [
  { id: 'build', label: 'Build', surfaces: [['design', 'Design'], ['secrets', 'Secrets']] as const },
  { id: 'test', label: 'Test', surfaces: [['activity', 'Activity'], ['evaluation', 'Evaluation']] as const },
  { id: 'access', label: 'Access', surfaces: [['app-access', 'App access']] as const },
];
const ids = (groups: ReturnType<typeof visibleSections>) => groups.flatMap(g => g.surfaces.map(([value]) => value));

describe('visibleSections', () => {
  it('hides advanced sections and empty groups by default', () => {
    expect(ids(visibleSections(GROUPS, { advanced: false, hosted: false, current: 'design' }))).toEqual(['design', 'secrets', 'activity']);
  });
  it('shows every section in advanced mode', () => {
    expect(ids(visibleSections(GROUPS, { advanced: true, hosted: false, current: 'design' }))).toEqual(['design', 'secrets', 'activity', 'evaluation', 'app-access']);
  });
  it('keeps the open section visible even when it is advanced', () => {
    expect(ids(visibleSections(GROUPS, { advanced: false, hosted: false, current: 'evaluation' }))).toContain('evaluation');
  });
  it('never shows app access in the hosted workspace', () => {
    expect(ids(visibleSections(GROUPS, { advanced: true, hosted: true, current: 'app-access' }))).not.toContain('app-access');
  });
});

describe('formatRunCost', () => {
  it('shows an estimate, flags unpriced usage, and never claims a zero cost it does not know', () => {
    expect(formatRunCost({ costUsd: 0.0312 })).toBe('≈ $0.0312');
    expect(formatRunCost({ costUsd: 1.5 })).toBe('≈ $1.50');
    expect(formatRunCost({ costUsd: 0.02, costUnpriced: true })).toBe('≈ $0.0200 + unpriced usage');
    expect(formatRunCost({ costUnpriced: true })).toBe('Cost unknown (no list price)');
    expect(formatRunCost({})).toBeUndefined();
  });
});

describe('runBlockedReason', () => {
  const ready = { busy: false, hasEntry: true, unsaved: 0, task: 'Brief me', running: false };
  it('returns nothing when the workflow can run', () => expect(runBlockedReason(ready)).toBeUndefined());
  it('explains each reason the run button is disabled', () => {
    expect(runBlockedReason({ ...ready, task: '  ' })).toMatch(/Enter a task/);
    expect(runBlockedReason({ ...ready, hasEntry: false })).toMatch(/agent/);
    expect(runBlockedReason({ ...ready, running: true })).toMatch(/in progress/);
    expect(runBlockedReason({ ...ready, unsaved: 2 })).toMatch(/Save or discard/);
  });
});
