import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

/**
 * The Obsidian app itself: which vaults it knows, and opening one there. Obsidian offers no command for adding a vault,
 * only its own list on disk, which it reads at start and writes back while it runs. So a new vault is added to that list
 * only while Obsidian is closed; otherwise the person adds it with Obsidian's own "Open folder as vault".
 */

const run = promisify(execFile);

export interface ObsidianSystem {
  readonly configDir: string;
  readonly isRunning: () => Promise<boolean>;
  /** Opens a link or a folder with the program the system has for it. */
  readonly open: (target: string) => Promise<void>;
}

function defaultConfigDir(): string {
  if (process.platform === 'win32') return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'obsidian');
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'obsidian');
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'obsidian');
}

async function isObsidianRunning(): Promise<boolean> {
  try {
    if (process.platform === 'win32') return /obsidian\.exe/i.test((await run('tasklist', ['/FI', 'IMAGENAME eq Obsidian.exe', '/NH', '/FO', 'CSV'], { windowsHide: true })).stdout);
    return !!(await run('pgrep', ['-xi', 'obsidian'])).stdout.trim();
  } catch (error) {
    // pgrep ends with 1 when nothing matches. Anything else is unknown, and then Obsidian's list is best left alone.
    return process.platform === 'win32' || (error as { code?: unknown }).code !== 1;
  }
}

function openWithSystem(target: string): Promise<void> {
  const isLink = target.startsWith('obsidian:');
  const [command, args]: [string, string[]] = process.platform === 'win32'
    ? (isLink ? ['rundll32.exe', ['url.dll,FileProtocolHandler', target]] : ['explorer.exe', [target]])
    : [process.platform === 'darwin' ? 'open' : 'xdg-open', [target]];
  return new Promise((done, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', () => reject(new Error('Could not open that from here.')));
    child.once('spawn', () => { child.unref(); done(); });
  });
}

export const obsidianSystem = (): ObsidianSystem => ({ configDir: defaultConfigDir(), isRunning: isObsidianRunning, open: openWithSystem });

interface KnownVault { readonly id: string; readonly path: string; readonly open: boolean }
interface VaultList { readonly vaults?: Readonly<Record<string, { readonly path?: unknown; readonly open?: unknown }>> }

const folderKey = (path: string): string => (process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path));
export const isSameFolder = (a: string, b: string): boolean => folderKey(a) === folderKey(b);

export class ObsidianApp {
  constructor(private readonly system: ObsidianSystem = obsidianSystem()) {}

  private get listPath(): string { return join(this.system.configDir, 'obsidian.json'); }

  private read(): VaultList | undefined {
    try { return JSON.parse(readFileSync(this.listPath, 'utf8')) as VaultList; } catch { return undefined; }
  }

  known(): KnownVault[] {
    return Object.entries(this.read()?.vaults ?? {}).flatMap(([id, vault]) => (typeof vault?.path === 'string' ? [{ id, path: vault.path, open: vault.open === true }] : []));
  }

  /** Whether Obsidian may have this vault open right now. */
  async isOpen(path: string): Promise<boolean> {
    return this.known().some((vault) => vault.open && isSameFolder(vault.path, path)) && this.system.isRunning();
  }

  private write(id: string, entry: Record<string, unknown>): void {
    const current = this.read();
    // A list that is there but cannot be read is not replaced.
    if (!current && existsSync(this.listPath)) throw new Error('Obsidian’s list of vaults could not be read.');
    const draft = `${this.listPath}.waystation`;
    writeFileSync(draft, JSON.stringify({ ...current, vaults: { ...current?.vaults, [id]: { ...current?.vaults?.[id], ...entry } } }), 'utf8');
    renameSync(draft, this.listPath);
  }

  /** Obsidian's id for the vault, adding it when that is possible. */
  private async idFor(path: string): Promise<string | undefined> {
    const existing = this.known().find((vault) => isSameFolder(vault.path, path));
    if (existing) return existing.id;
    if (!existsSync(this.system.configDir) || await this.system.isRunning()) return undefined;
    const id = randomBytes(8).toString('hex');
    this.write(id, { path, ts: Date.now() });
    return id;
  }

  /** Opens a vault, or one file in it. When Obsidian does not know the vault yet, its folder opens and `added` is false. */
  async open(path: string, file?: string): Promise<{ readonly added: boolean }> {
    const id = await this.idFor(path);
    if (!id) { await this.system.open(path); return { added: false }; }
    await this.system.open(`obsidian://open?vault=${id}${file ? `&file=${encodeURIComponent(file)}` : ''}`);
    return { added: true };
  }

  /** Follows a vault to its new place, so Obsidian still finds it. False when Obsidian has to be told by hand. */
  async moved(from: string, to: string): Promise<boolean> {
    const entry = this.known().find((vault) => isSameFolder(vault.path, from));
    if (!entry) return true;
    if (await this.system.isRunning()) return false;
    this.write(entry.id, { path: to });
    return true;
  }
}
