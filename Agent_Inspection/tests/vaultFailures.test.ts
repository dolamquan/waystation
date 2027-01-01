import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { passagesFrom } from '../daemon/knowledge/libraryIndex.ts';
import { moveVaultFolder } from '../daemon/knowledge/vaultFiles.ts';

/** Another drive, and a program that keeps the old folder open. */
const disk = vi.hoisted(() => ({ locked: '' }));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    rename: async () => { throw Object.assign(new Error('other drive'), { code: 'EXDEV' }); },
    rm: async (path: string, options: object) => {
      if (path === disk.locked) throw Object.assign(new Error('in use'), { code: 'EBUSY' });
      return real.rm(path, options);
    },
  };
});

const made: string[] = [];
afterEach(() => { disk.locked = ''; vi.restoreAllMocks(); for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true }); });

function vaultFolder() {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'vault-move-')));
  made.push(home);
  const from = join(home, 'Library');
  const parent = join(home, 'other drive');
  mkdirSync(join(from, 'Notes'), { recursive: true });
  mkdirSync(parent);
  writeFileSync(join(from, 'Notes', 'a.md'), 'text');
  return { from, parent, to: join(parent, 'Library') };
}

describe('moving a vault to another drive', () => {
  it('copies it and removes the original', async () => {
    const { from, parent, to } = vaultFolder();
    expect(await moveVaultFolder(from, parent)).toEqual({ path: to, isLeftover: false });
    expect(readFileSync(join(to, 'Notes', 'a.md'), 'utf8')).toBe('text');
    expect(existsSync(from)).toBe(false);
  });

  it('uses the complete copy when the original cannot be removed, and says so', async () => {
    const { from, parent, to } = vaultFolder();
    disk.locked = from;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await moveVaultFolder(from, parent)).toEqual({ path: to, isLeftover: true });
    expect(readFileSync(join(to, 'Notes', 'a.md'), 'utf8')).toBe('text');
  });
});

describe('reading notes into the index', () => {
  it('finds headings in files with Windows line ends', () => {
    expect(passagesFrom('# One\r\ntext\r\n\r\n## Two\r\nmore').map((passage) => passage.heading)).toEqual(['One', 'Two']);
  });

  it('stays fast on a line made to be slow', () => {
    const started = Date.now();
    passagesFrom(`# ${' '.repeat(200_000)}\r`);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
