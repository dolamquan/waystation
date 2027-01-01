import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { ContextDocs } from '../daemon/library/contextDocs.ts';
import type { LibraryDeps } from '../daemon/library/deps.ts';
import { LibraryScopes } from '../daemon/library/scopes.ts';
import { SecretStore } from '../daemon/library/secretStore.ts';
import { SkillLibrary } from '../daemon/library/skillLibrary.ts';
import { TowerStore } from '../daemon/store/db.ts';
import { memberExtras } from '../daemon/towerTeams.ts';
import { applyScoped } from '../web/src/library/scopedLoadout.ts';
import { tempDir } from './helpers.ts';

function harness() {
  const root = tempDir('scopes-');
  const project = join(root, 'app');
  const sibling = join(root, 'app-two');
  [project, sibling, join(project, 'packages', 'web')].forEach((dir) => mkdirSync(dir, { recursive: true }));
  const deps: LibraryDeps = {
    store: new TowerStore(':memory:'),
    secrets: new SecretStore(':memory:'),
    paths: { skillsLibraryDir: join(root, 'skills'), docsDir: join(root, 'docs'), loadoutsDir: join(root, 'loadouts'), claudeHome: join(root, 'claude') },
    audit: () => undefined,
  };
  const skills = new SkillLibrary(deps);
  const docs = new ContextDocs(deps);
  const skillInput = { name: 'Tidy', description: 'Use when tidying', body: 'Tidy up.' };
  return { root, project, sibling, skills, docs, skillInput, scopes: new LibraryScopes(deps, skills, docs),
    skill: skills.create(skillInput), doc: docs.create({ title: 'Rules', content: 'Be kind' }) };
}

describe('LibraryScopes', () => {
  let h: ReturnType<typeof harness>;
  beforeEach(() => { h = harness(); });

  it('gives agents nothing until a scope is chosen', () => {
    expect(h.scopes.defaults(h.project)).toEqual({});
    expect(h.scopes.list()).toEqual({ skills: {}, docs: {} });
  });

  it('gives items for all agents to every folder', () => {
    h.scopes.set('doc', h.doc.id, { mode: 'all' });
    h.scopes.set('skill', h.skill.id, { mode: 'all' });
    expect(h.scopes.defaults(h.sibling)).toEqual({ skillIds: [h.skill.id], docIds: [h.doc.id] });
    expect(h.scopes.defaults('')).toEqual({ skillIds: [h.skill.id], docIds: [h.doc.id] });
  });

  it('matches a project folder and its subfolders, not a sibling sharing its prefix', () => {
    h.scopes.set('doc', h.doc.id, { mode: 'projects', projects: [h.project] });
    expect(h.scopes.defaults(h.project)).toEqual({ docIds: [h.doc.id] });
    expect(h.scopes.defaults(join(h.project, 'packages', 'web'))).toEqual({ docIds: [h.doc.id] });
    expect(h.scopes.defaults(h.sibling)).toEqual({});
    expect(h.scopes.defaults(h.root)).toEqual({});
    expect(h.scopes.defaults('packages')).toEqual({});
  });

  it('goes back to manual', () => {
    h.scopes.set('doc', h.doc.id, { mode: 'all' });
    h.scopes.set('doc', h.doc.id, { mode: 'manual' });
    expect(h.scopes.defaults(h.project)).toEqual({});
  });

  it('never scopes more items than a launch accepts', () => {
    const docs = Array.from({ length: 51 }, (_, i) => h.docs.create({ title: `D${i}`, content: 'x' }));
    docs.slice(0, 50).forEach((doc) => h.scopes.set('doc', doc.id, { mode: 'all' }));
    expect(() => h.scopes.set('doc', docs[50].id, { mode: 'all' })).toThrow(/At most 50/);
    h.scopes.set('doc', docs[0].id, { mode: 'projects', projects: [h.project] });
  });

  it('carries a team member\'s docs and skills into its CLI session', () => {
    const loadout = { docIds: [h.doc.id], skillIds: [h.skill.id] };
    const claude = memberExtras(loadout, 'claude', 'managed:1', [h.docs, h.skills]);
    expect(claude.appendSystemPrompt).toContain('Be kind');
    expect(claude.plugins).toHaveLength(1);
    expect(memberExtras(loadout, 'codex', 'managed:1', [h.docs, h.skills]).appendSystemPrompt).toContain('SKILL.md');
    expect(memberExtras(undefined, 'claude', 'managed:1', [h.docs, h.skills]).appendSystemPrompt).toBeUndefined();
  });

  it('refuses bad scopes, folders and ids', () => {
    expect(() => h.scopes.set('doc', h.doc.id, { mode: 'sometimes' })).toThrow(/mode/);
    expect(() => h.scopes.set('doc', h.doc.id, { mode: 'projects', projects: [] })).toThrow(/at least one/i);
    expect(() => h.scopes.set('doc', h.doc.id, { mode: 'projects', projects: ['relative'] })).toThrow(/full path/);
    expect(() => h.scopes.set('doc', h.doc.id, { mode: 'projects', projects: [join(h.root, 'nope')] })).toThrow(/not found/);
    expect(() => h.scopes.set('doc', 'doc_00000000', { mode: 'all' })).toThrow(/unknown/i);
    expect(() => h.scopes.set('skill', 'nope', { mode: 'all' })).toThrow(/unknown/i);
  });

  it('forgets the scope of a deleted item, even when a skill is created again under the same name', () => {
    h.scopes.set('doc', h.doc.id, { mode: 'all' });
    h.scopes.set('skill', h.skill.id, { mode: 'all' });
    h.docs.remove(h.doc.id);
    h.skills.remove(h.skill.id);
    h.skills.create(h.skillInput);
    expect(h.scopes.defaults(h.project)).toEqual({});
  });
});

describe('applyScoped', () => {
  it('adds what applies and keeps what the operator picked', () => {
    expect(applyScoped({ docIds: ['mine'], mcpIds: ['m'] }, {}, { docIds: ['auto'], skillIds: ['s'] }))
      .toEqual({ docIds: ['mine', 'auto'], mcpIds: ['m'], skillIds: ['s'] });
  });

  it('swaps project items when the folder changes', () => {
    expect(applyScoped({ docIds: ['mine', 'a'] }, { docIds: ['a'] }, { docIds: ['b'] })).toEqual({ docIds: ['mine', 'b'] });
    expect(applyScoped({ docIds: ['a'] }, { docIds: ['a'] }, {})).toEqual({});
  });

  it('does not tick again what the operator unticked', () => {
    expect(applyScoped({}, { docIds: ['a'] }, { docIds: ['a'] })).toEqual({});
  });
});
