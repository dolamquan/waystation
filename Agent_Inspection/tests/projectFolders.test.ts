import { mkdtempSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProjectFolderError, ProjectFolders, validFolderName } from '../daemon/files/projectFolders.ts';
import { TowerStore } from '../daemon/store/db.ts';

describe('validFolderName', () => {
  it('accepts an ordinary name and trims it', () => {
    expect(validFolderName('  my-app ')).toBe('my-app');
  });

  it.each([
    ['', 'empty'],
    ['a/b', 'a separator'],
    ['a\\b', 'a backslash'],
    ['..', 'a parent reference'],
    ['.', 'the current folder'],
    ['CON', 'a reserved device name'],
    ['lpt1.txt', 'a reserved device name with an extension'],
    ['name.', 'a trailing dot'],
    ['what?', 'a wildcard'],
    ['a:b', 'an NTFS stream'],
    ['x'.repeat(121), 'too long'],
  ])('rejects %j (%s)', (raw) => {
    expect(() => validFolderName(raw)).toThrow(ProjectFolderError);
  });
});

describe('ProjectFolders', () => {
  let root: string;
  let store: TowerStore;
  let folders: ProjectFolders;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'waystation-folders-')));
    store = new TowerStore(':memory:');
    folders = new ProjectFolders(store);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('opens an existing folder and lists it', () => {
    const opened = folders.open({ path: root });

    expect(opened.path).toBe(root);
    expect(folders.list().map((folder) => folder.path)).toEqual([root]);
  });

  it('opening the same folder twice keeps one entry', () => {
    const first = folders.open({ path: root });
    const second = folders.open({ path: `${root}\\` });

    expect(second.id).toBe(first.id);
    expect(folders.list()).toHaveLength(1);
  });

  it('creates a new folder inside a parent and opens it', () => {
    const opened = folders.open({ parent: root, name: 'fresh-project' });

    expect(opened.path).toBe(join(root, 'fresh-project'));
    expect(statSync(opened.path).isDirectory()).toBe(true);
    expect(opened.created).toBe(true);
  });

  it('refuses to create over an existing folder or file', () => {
    mkdirSync(join(root, 'taken'));
    writeFileSync(join(root, 'file'), 'x');

    expect(() => folders.open({ parent: root, name: 'taken' })).toThrow(/already exists/);
    expect(() => folders.open({ parent: root, name: 'file' })).toThrow(/already exists/);
  });

  it('rejects relative, missing and network paths', () => {
    expect(() => folders.open({ path: 'relative\\dir' })).toThrow(ProjectFolderError);
    expect(() => folders.open({ path: join(root, 'missing') })).toThrow(/does not exist/);
    expect(() => folders.open({ path: '\\\\server\\share' })).toThrow(/Network/);
    expect(() => folders.open({ parent: '\\\\server\\share', name: 'x' })).toThrow(/Network/);
  });

  it('forgets a folder without touching it on disk', () => {
    const opened = folders.open({ path: root });

    expect(folders.forget(opened.id)).toBe(true);
    expect(folders.list()).toEqual([]);
    expect(statSync(root).isDirectory()).toBe(true);
    expect(folders.forget(opened.id)).toBe(false);
  });
});
