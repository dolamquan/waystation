import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { noFilterConfig, runGit } from '../outputs/git.ts';
import { resolveInsideCwd } from '../outputs/pathSafety.ts';
import type { DiffFile } from '../../shared/review.ts';
import { parseUnifiedDiff } from './diffParse.ts';

/** git's well-known empty tree: the base when a repository has no commits yet. */
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const SAFE_DIFF = ['--no-ext-diff', '--no-textconv', '--no-color'];
const DIFF_BUFFER = 24 * 1024 * 1024;
const RESTORE_BATCH = 100;

export interface TreeDiff {
  readonly files: DiffFile[];
  /** git's output hit the buffer cap: later files are missing. */
  readonly truncated: boolean;
}

/** Diff between two tree-ish objects, limited to (and relative to) the agent's folder. */
export async function treeDiff(cwd: string, base: string, head: string): Promise<TreeDiff> {
  // Compare the two stored trees without consulting the working tree or its clean filters.
  const result = await runGit(cwd, ['diff-tree', '-r', '-p', ...SAFE_DIFF, '-M', '--relative', base, head, '--', '.'], true, { maxBuffer: DIFF_BUFFER });
  if (result.code !== 0 && !result.overflow) throw new Error(result.stderr.trim().split('\n')[0] || 'git diff failed');
  return { files: parseUnifiedDiff(result.stdout), truncated: result.overflow };
}

const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const MAX_CACHED_DIFFS = 24;
/** Diffs between two object ids, most recently used last. Shared results: callers must not mutate them. */
const diffCache = new Map<string, Promise<TreeDiff>>();

/**
 * `treeDiff`, remembered when both sides are object ids. Commits and trees never change, so the diff between
 * two of them never does either: a review refreshed with no new edits skips git and the parse entirely.
 */
export function cachedTreeDiff(cwd: string, base: string, head: string): Promise<TreeDiff> {
  if (!OBJECT_ID.test(base) || !OBJECT_ID.test(head)) return treeDiff(cwd, base, head);
  const key = `${cwd}\0${base}\0${head}`;
  const hit = diffCache.get(key);
  if (hit) {
    diffCache.delete(key);
    diffCache.set(key, hit);
    return hit;
  }
  const run = treeDiff(cwd, base, head);
  diffCache.set(key, run);
  if (diffCache.size > MAX_CACHED_DIFFS) diffCache.delete(diffCache.keys().next().value as string);
  run.catch(() => { if (diffCache.get(key) === run) diffCache.delete(key); });
  return run;
}

/** Test hook: how many diffs are cached. */
export const cachedDiffCount = (): number => diffCache.size;

export async function headCommit(cwd: string): Promise<string | undefined> {
  const head = await runGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  return head.code === 0 ? head.stdout.trim() : undefined;
}

/** Where the current branch left its base: origin's default branch, else main or master. */
export async function branchBase(cwd: string): Promise<{ commit: string; label: string } | undefined> {
  const candidates = ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master'];
  for (const candidate of candidates) {
    const base = await runGit(cwd, ['merge-base', 'HEAD', candidate], false);
    if (base.code === 0 && base.stdout.trim()) return { commit: base.stdout.trim(), label: candidate };
  }
  return undefined;
}

export interface RestoreResult {
  readonly restored: string[];
  readonly deleted: string[];
}

/**
 * Makes each file in `files` (a diff from `base` to the current tree) match `base` again: changed and deleted
 * files are restored from `base`, files that did not exist there are removed. Only the working tree is written;
 * the index and branch stay as they are. Every path is checked to be inside the agent's folder first.
 */
export async function restoreFiles(cwd: string, base: string, files: readonly DiffFile[]): Promise<RestoreResult> {
  const restore: string[] = [];
  const remove: string[] = [];
  for (const file of files) {
    if (file.status === 'added') remove.push(file.path);
    else if (file.status === 'renamed') { remove.push(file.path); if (file.oldPath) restore.push(file.oldPath); }
    else restore.push(file.path);
  }
  for (const path of [...restore, ...remove]) resolveInsideCwd(cwd, path);
  // Smudge filters from the repository's config would run as the daemon: all disabled.
  const config = await noFilterConfig(cwd);
  for (let i = 0; i < restore.length; i += RESTORE_BATCH) {
    const batch = restore.slice(i, i + RESTORE_BATCH);
    const result = await runGit(cwd, ['restore', `--source=${base}`, '--worktree', '--', ...batch], true, { config });
    if (result.code !== 0) throw new Error(result.stderr.trim().split('\n')[0] || 'git restore failed');
  }
  for (const path of remove) {
    const safe = resolveInsideCwd(cwd, path);
    // The path as named, not its real path: removing a symlink must remove the link, never its target.
    await rm(join(safe.root, ...safe.rel.split('/')), { force: true });
  }
  return { restored: restore, deleted: remove };
}
