import { statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { isInside } from '../managed/writeGuard.ts';
import type { ContextDocs } from './contextDocs.ts';
import type { LibraryDeps } from './deps.ts';
import type { SkillLibrary } from './skillLibrary.ts';
import { LibraryInputError, type LibraryScope, type LibraryScopesView, type ScopedKind, type ScopedLoadout } from './types.ts';

const TABLE = 'library_scopes';
const MAX_PROJECTS = 20;
/** A loadout takes at most 50 ids per kind, so no folder can ever match more than a launch accepts. */
const MAX_SCOPED_PER_KIND = 50;
const MAX_PATH_CHARS = 1000;
const MANUAL: LibraryScope = { mode: 'manual' };

interface ScopeRecord {
  /** `<kind>:<item id>`, see `recordId`. */
  readonly id: string;
  readonly kind: ScopedKind;
  readonly itemId: string;
  readonly scope: LibraryScope;
}

const recordId = (kind: ScopedKind, itemId: string): string => `${kind}:${itemId}`;

/** Called when an item is deleted. Skill ids come from their folder, so a new skill of that name would inherit it. */
export function forgetScope(store: LibraryDeps['store'], kind: ScopedKind, itemId: string): void {
  store.deleteRecord(TABLE, recordId(kind, itemId));
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function parseProject(value: unknown, saved: readonly string[]): string {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_PATH_CHARS || !isAbsolute(value.trim())) {
    throw new LibraryInputError('Each project must be the full path of a folder.');
  }
  const path = resolve(value.trim());
  // A folder saved earlier may be offline or gone by now; that must not block changing the others.
  if (!saved.includes(path) && !isFolder(path)) throw new LibraryInputError(`Project folder not found: ${path}`);
  return path;
}

function parseScope(raw: unknown, current: LibraryScope): LibraryScope {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (body.mode === 'manual' || body.mode === 'all') return { mode: body.mode };
  if (body.mode !== 'projects') throw new LibraryInputError('mode must be manual, all or projects');
  if (!Array.isArray(body.projects) || body.projects.length === 0) throw new LibraryInputError('Choose at least one project folder.');
  if (body.projects.length > MAX_PROJECTS) throw new LibraryInputError(`Choose at most ${MAX_PROJECTS} project folders.`);
  const saved = current.mode === 'projects' ? current.projects : [];
  return { mode: 'projects', projects: [...new Set(body.projects.map((project) => parseProject(project, saved)))] };
}

/** Exported for its one rule: a project covers its subfolders, and a relative folder matches no project. */
export function scopeApplies(scope: LibraryScope, cwd: string): boolean {
  if (scope.mode === 'all') return true;
  return scope.mode === 'projects' && isAbsolute(cwd) && scope.projects.some((project) => isInside(project, cwd));
}

/** Which agents a skill or context doc is pre-selected for. Items without a record are picked by hand. */
export class LibraryScopes {
  constructor(
    private readonly deps: LibraryDeps,
    private readonly skills: SkillLibrary,
    private readonly docs: ContextDocs,
  ) {}

  list(): LibraryScopesView {
    const records = this.records();
    const of = (kind: ScopedKind) => Object.fromEntries(records.filter((r) => r.kind === kind).map((r) => [r.itemId, r.scope]));
    return { skills: of('skill'), docs: of('doc') };
  }

  set(kind: ScopedKind, itemId: string, raw: unknown): LibraryScope {
    this.requireItem(kind, itemId);
    const id = recordId(kind, itemId);
    const scope = parseScope(raw, this.deps.store.loadRecord<ScopeRecord>(TABLE, id)?.scope ?? MANUAL);
    if (scope.mode === 'manual') forgetScope(this.deps.store, kind, itemId);
    else {
      const others = this.records().filter((record) => record.kind === kind && record.id !== id);
      if (others.length >= MAX_SCOPED_PER_KIND) throw new LibraryInputError(`At most ${MAX_SCOPED_PER_KIND} ${kind}s can be given to agents automatically. Set another one back to manual first.`);
      this.deps.store.saveRecord<ScopeRecord>(TABLE, { id, kind, itemId, scope });
    }
    this.deps.audit('library_scope', id, scope);
    return scope;
  }

  /** What an agent started in `cwd` gets unless the operator changes it. */
  defaults(cwd: string): ScopedLoadout {
    const applies = this.records().filter((record) => scopeApplies(record.scope, cwd.trim()));
    const idsOf = (kind: ScopedKind) => applies.filter((r) => r.kind === kind).map((r) => r.itemId);
    const skillIds = idsOf('skill');
    const docIds = idsOf('doc');
    return { ...(skillIds.length ? { skillIds } : {}), ...(docIds.length ? { docIds } : {}) };
  }

  /** Records whose item still exists: a local skill's folder can be deleted outside Waystation. */
  private records(): ScopeRecord[] {
    const records = this.deps.store.loadRecords<ScopeRecord>(TABLE);
    if (!records.length) return [];
    const existing = new Set([
      ...this.skills.list().map((skill) => recordId('skill', skill.id)),
      ...this.docs.list().map((doc) => recordId('doc', doc.id)),
    ]);
    return records.filter((record) => existing.has(record.id));
  }

  private requireItem(kind: ScopedKind, itemId: string): void {
    if (kind === 'doc') {
      if (!this.docs.list().some((doc) => doc.id === itemId)) throw new LibraryInputError('Unknown context doc.');
      return;
    }
    const skill = this.skills.list().find((candidate) => candidate.id === itemId);
    if (!skill) throw new LibraryInputError('Unknown skill.');
    // A plugin skill's id changes with every plugin version, so a scope on it would silently lapse.
    if (skill.source.startsWith('plugin:')) throw new LibraryInputError('Plugin skills follow their plugin. Duplicate this skill to choose which agents get it.');
  }
}
