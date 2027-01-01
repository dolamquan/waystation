import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { VaultAssignment, VaultRecord } from '../../shared/vaults.ts';
import type { TowerStore } from '../store/db.ts';
import { isSameFolder } from './obsidianApp.ts';
import { checkVaultPath, checkWriteFolder, VaultError } from './vault.ts';

const VAULTS = 'knowledge_vaults';
const ASSIGNMENTS = 'knowledge_vault_assignments';
const SETTINGS = 'knowledge_settings';
const DEFAULT = 'default-vault';
const MAX_VAULTS = 50;
const MAX_ASSIGNMENTS = 500;
const MAX_NAME = 80;

const fail = (message: string): never => { throw new VaultError(message); };
function isWithin(root: string, path: string): boolean {
  // On Windows, relative() returns an absolute path for another drive.
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}
const folderKey = (path: string): string => { const full = resolve(path); return `folder:${process.platform === 'win32' ? full.toLowerCase() : full}`; };

/** Agents read a whole vault, so a drive or a home folder is refused: it holds far more than notes. */
export function checkNewVaultPath(raw: unknown): string {
  const path = checkVaultPath(raw);
  if (dirname(path) === path || isWithin(path, homedir())) return fail('Choose a folder that holds only notes, not a whole drive or your home folder.');
  return path;
}

export interface VaultUser { readonly agentId?: string; readonly cwd?: string }

/** Which vaults are connected, which one is the default, and which agents use which. */
export class VaultRegistry {
  constructor(private readonly store: TowerStore) {}

  list(): VaultRecord[] { return this.store.loadRecords<VaultRecord>(VAULTS).sort((a, b) => a.createdAt - b.createdAt); }
  get(id: string): VaultRecord | undefined { return this.store.loadRecord<VaultRecord>(VAULTS, id); }
  require(id: unknown): VaultRecord { return (typeof id === 'string' ? this.get(id) : undefined) ?? fail('That vault is no longer connected.'); }
  at(path: string): VaultRecord | undefined { return this.list().find((vault) => isSameFolder(vault.path, path)); }

  get defaultId(): string | undefined {
    const id = this.store.loadRecord<{ id: string; vaultId?: string }>(SETTINGS, DEFAULT)?.vaultId;
    return id && this.get(id) ? id : undefined;
  }
  setDefault(vaultId: string | undefined): void {
    if (vaultId) this.require(vaultId);
    this.store.saveRecord(SETTINGS, { id: DEFAULT, ...(vaultId ? { vaultId } : {}) });
  }

  /** Connects a folder that was already checked. The first vault becomes the default. */
  add(path: string, details: Partial<Pick<VaultRecord, 'name' | 'writeFolder' | 'agentRead' | 'agentWrite'>> = {}): VaultRecord {
    const existing = this.at(path);
    if (existing) return existing;
    const all = this.list();
    if (all.length >= MAX_VAULTS) return fail(`Waystation connects up to ${MAX_VAULTS} vaults.`);
    const vault: VaultRecord = {
      id: randomUUID(), name: (details.name ?? basename(path)).slice(0, MAX_NAME) || 'Vault', path, writeFolder: checkWriteFolder(details.writeFolder),
      agentRead: details.agentRead ?? true, agentWrite: details.agentWrite ?? false, createdAt: Date.now(),
    };
    this.store.saveRecord(VAULTS, vault);
    if (!this.defaultId) this.setDefault(vault.id);
    return vault;
  }

  update(id: string, body: Record<string, unknown>): VaultRecord {
    const vault = this.require(id);
    const name = typeof body.name === 'string' ? body.name.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME) : vault.name;
    const next: VaultRecord = {
      ...vault, name: name || fail('Give the vault a name.'),
      writeFolder: body.writeFolder === undefined ? vault.writeFolder : checkWriteFolder(body.writeFolder),
      agentRead: typeof body.agentRead === 'boolean' ? body.agentRead : vault.agentRead,
      agentWrite: typeof body.agentWrite === 'boolean' ? body.agentWrite : vault.agentWrite,
    };
    this.store.saveRecord(VAULTS, next);
    return next;
  }

  /** The folder is somewhere else now. */
  relocate(id: string, path: string): VaultRecord {
    const taken = this.at(path);
    if (taken && taken.id !== id) return fail(`That folder is already connected as "${taken.name}".`);
    const next = { ...this.require(id), path };
    this.store.saveRecord(VAULTS, next);
    return next;
  }

  /** Forgets the vault. Its files are not touched. */
  remove(id: string): void {
    this.require(id);
    for (const item of this.assignments()) if (item.vaultId === id) this.store.deleteRecord(ASSIGNMENTS, item.id);
    const wasDefault = this.defaultId === id;
    this.store.deleteRecord(VAULTS, id);
    if (wasDefault) this.setDefault(undefined);
  }

  assignments(): VaultAssignment[] { return this.store.loadRecords<VaultAssignment>(ASSIGNMENTS); }

  /** `vaultId: undefined` goes back to the default vault, null means no vault at all. */
  assign(target: { readonly agentId?: string; readonly folder?: string }, vaultId: string | null | undefined, label: string): void {
    const id = target.agentId ? `agent:${target.agentId}` : target.folder ? folderKey(target.folder) : fail('Choose an agent or a folder.');
    if (vaultId === undefined) { this.store.deleteRecord(ASSIGNMENTS, id); return; }
    if (vaultId !== null) this.require(vaultId);
    if (this.assignments().filter((item) => item.id !== id).length >= MAX_ASSIGNMENTS) fail('Too many agents have a vault of their own. Remove some first.');
    this.store.saveRecord(ASSIGNMENTS, { id, vaultId, label: label.slice(0, 200) || id } satisfies VaultAssignment);
  }

  /** The agent's own vault, else that of the closest folder around its working folder, else the default. */
  forAgent({ agentId, cwd }: VaultUser): VaultRecord | undefined {
    const all = this.assignments();
    const own = agentId ? all.find((item) => item.id === `agent:${agentId}`) : undefined;
    const around = own || !cwd ? undefined : all.filter((item) => item.id.startsWith('folder:') && isWithin(item.id.slice(7), folderKey(cwd).slice(7))).sort((a, b) => b.id.length - a.id.length)[0];
    const chosen = own ?? around;
    if (chosen) return chosen.vaultId ? this.get(chosen.vaultId) : undefined;
    return this.defaultId ? this.get(this.defaultId) : undefined;
  }
}
