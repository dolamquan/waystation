import { existsSync, renameSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { isSeq, parseDocument, type Document } from 'yaml';
import { z } from 'zod';
import { ConfigError, SAFE_REF, loadConfig, parseConfig } from './config.ts';
import { run } from './proc.ts';
import { Store } from './store.ts';

/** Adds a repo on this machine to config.yml, keeping the owner's comments. Finished work arrives there as branches. */

const GIT_TIMEOUT_MS = 30_000;
const inputSchema = z.strictObject({
  path: z.string().trim().min(1, 'Give the folder of a git repo.'),
  base: z.string().trim().regex(SAFE_REF, 'That is not a branch name.').default('main'),
  setup: z.string().trim().max(2_000).default(''),
  check: z.string().trim().max(2_000).default(''),
});
export type NewRepo = z.input<typeof inputSchema>;

async function git(path: string, ...args: string[]): Promise<string | undefined> {
  const result = await run('git', ['-C', path, ...args], { timeoutMs: GIT_TIMEOUT_MS }).catch(() => undefined);
  return result?.code === 0 ? result.stdout.toString().trim() : undefined;
}

function namesInUse(home: string): string[] {
  const path = join(home, 'foundry.db');
  if (!existsSync(path)) return [];
  const store = new Store(path);
  try {
    return store.tickets().map(ticket => ticket.repo);
  } finally {
    store.close();
  }
}

function freeName(path: string, taken: readonly string[]): string {
  const name = `local/${basename(path).replace(/\.git$/, '').replace(/[^A-Za-z0-9_.-]+/g, '-') || 'repo'}`;
  let number = 2;
  let free = name;
  while (taken.includes(free)) free = `${name}-${number++}`;
  return free;
}

/** Changes config.yml without losing the owner's comments. A change that would break it is refused. */
export function editConfig(home: string, change: (document: Document) => void): void {
  const file = join(home, 'config.yml');
  const document = parseDocument(readFileSync(file, 'utf8'));
  parseConfig(document.toString(), file);
  change(document);
  const text = document.toString();
  parseConfig(text, file);
  writeFileSync(`${file}.new`, text);
  renameSync(`${file}.new`, file);
}

export function saveRepo(home: string, repo: object, { setup, check }: { readonly setup: string; readonly check: string }): void {
  const entry = { ...repo, ...(check ? { rules: { ...(setup ? { setup } : {}), checks: [{ name: 'check', run: check }] } } : {}) };
  editConfig(home, document => {
    if (isSeq(document.get('repos'))) document.addIn(['repos'], document.createNode(entry));
    else document.set('repos', [entry]);
  });
}

export async function addRepo(home: string, raw: unknown): Promise<string> {
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success) throw new ConfigError(parsed.error.issues[0]?.message ?? 'Give the folder of a git repo.');
  const { path, base, setup, check } = parsed.data;
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path)) throw new ConfigError('Give the full path of a folder on this machine.');
  // A plain folder inside a bigger repo would otherwise count as that repo.
  const isTop = await git(path, 'rev-parse', '--show-prefix') === '' && await git(path, 'rev-parse', '--is-inside-work-tree') === 'true';
  const root = isTop ? await git(path, 'rev-parse', '--show-toplevel') : await git(path, 'rev-parse', '--is-bare-repository') === 'true' ? path : undefined;
  if (!root) throw new ConfigError(`${path} is not a git repo, or not its top folder.`);
  if (!await git(root, 'rev-parse', '--verify', '--quiet', `refs/heads/${base}^{commit}`)) throw new ConfigError(`${root} has no commits on a branch called ${base}.`);
  if (!check && await git(root, 'cat-file', '-e', `${base}:.foundry.yml`) === undefined) {
    throw new ConfigError('Give the command that checks the work, such as "npm test".');
  }

  const { repos } = loadConfig(home);
  const remote = root.replaceAll('\\', '/');
  const existing = repos.find(repo => repo.remote?.toLowerCase() === remote.toLowerCase());
  if (existing) throw new ConfigError(`That repo is already here as ${existing.name}.`);
  // A name that old tickets still use would point them at this repo.
  const name = freeName(root, [...repos.map(repo => repo.name), ...namesInUse(home)]);
  saveRepo(home, { name, remote, base, publish: 'branch' }, { setup, check });
  return name;
}
