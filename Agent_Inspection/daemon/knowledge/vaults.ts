import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { PassageHit, VaultFile, VaultRecord, VaultStatus, VaultsView } from '../../shared/vaults.ts';
import type { TowerStore } from '../store/db.ts';
import { LibraryIndex } from './libraryIndex.ts';
import { isSameFolder, ObsidianApp } from './obsidianApp.ts';
import { checkWriteFolder, Vault, VaultError } from './vault.ts';
import { addFile, createVaultFolder, moveFile, moveVaultFolder, uploadedFile } from './vaultFiles.ts';
import { checkNewVaultPath, VaultRegistry, type VaultUser } from './vaultRegistry.ts';

type Body = Record<string, unknown>;
export interface LinkedProject { readonly id: string; readonly title: string; readonly isBusy: boolean }

export interface VaultsDeps {
  readonly store: TowerStore;
  readonly index?: LibraryIndex;
  readonly obsidian?: ObsidianApp;
  readonly audit: (action: string, target: string, detail: unknown) => void;
}

const fail = (message: string): never => { throw new VaultError(message); };
const MAX_LISTED = 2000;
/** How much of a paper an agent or the preview gets at once. */
const MAX_TEXT_CHARS = 60_000;

/** The operator's vaults: making, connecting, searching, filling and moving them. */
export class Vaults {
  readonly registry: VaultRegistry;
  readonly index: LibraryIndex;
  private readonly obsidian: ObsidianApp;
  private readonly open = new Map<string, Vault>();
  private readonly moving = new Set<string>();
  /** Research projects that keep their notes in a vault. Set by the research service. */
  linkedProjects: (vaultId: string) => readonly LinkedProject[] = () => [];

  constructor(private readonly deps: VaultsDeps) {
    this.registry = new VaultRegistry(deps.store);
    this.index = deps.index ?? new LibraryIndex(':memory:');
    this.obsidian = deps.obsidian ?? new ObsidianApp();
  }

  isMissing(record: VaultRecord): boolean {
    try { return !statSync(record.path).isDirectory(); } catch { return true; }
  }

  /** The vault's folder, ready to use. */
  vault(id: unknown): Vault {
    const record = this.registry.require(id);
    if (this.moving.has(record.id)) return fail(`"${record.name}" is being moved. Try again when that is done.`);
    if (this.isMissing(record)) return fail(`The folder of "${record.name}" is not at ${record.path}. Open Vaults and show Waystation where it is now.`);
    const known = this.open.get(record.id);
    if (known?.root === record.path && known.writeFolder === record.writeFolder) return known;
    const vault = new Vault(record.path, record.writeFolder);
    this.open.set(record.id, vault);
    return vault;
  }

  scope(id: string): { scope: string; root: string } { return { scope: `vault:${id}`, root: this.vault(id).root }; }

  /** The vault an agent uses, or an error that tells the agent what to do instead. */
  forAgent(user: VaultUser, wantsToWrite: boolean): { record: VaultRecord; vault: Vault } {
    const record = this.registry.forAgent(user) ?? fail('The operator has not given this agent an Obsidian vault.');
    if (!record.agentRead) fail('The operator has not allowed agents to read the vault.');
    if (wantsToWrite && !record.agentWrite) fail(`The operator has not allowed agents to write notes. Return the content instead, or ask the operator to allow writes into "${record.writeFolder}".`);
    return { record, vault: this.vault(record.id) };
  }

  // ---- overview ----

  private status(record: VaultRecord): VaultStatus {
    return {
      ...record, missing: this.isMissing(record), isDefault: this.registry.defaultId === record.id, ...this.index.counts(`vault:${record.id}`),
      projects: this.linkedProjects(record.id).map(({ id, title }) => ({ id, title })),
    };
  }

  async view(): Promise<VaultsView> {
    const records = this.registry.list();
    await Promise.all(records.filter((record) => !this.isMissing(record) && !this.moving.has(record.id)).map((record) => this.index.sync(this.scope(record.id)).catch((error: Error) => console.error('[vaults] could not read a vault:', error.message))));
    const documents = join(homedir(), 'Documents');
    return {
      vaults: records.map((record) => this.status(record)), assignments: this.registry.assignments(),
      found: this.obsidian.known().filter((known) => existsSync(known.path) && !records.some((record) => isSameFolder(record.path, known.path))).map(({ path }) => ({ path, name: basename(path) })),
      suggestedParent: records[0] ? dirname(records[0].path) : existsSync(documents) ? documents : homedir(),
    };
  }

  // ---- connecting ----

  create(body: Body): VaultRecord {
    const record = this.registry.add(checkNewVaultPath(createVaultFolder(body.parent, body.name)));
    this.deps.audit('vault_create', record.id, { name: record.name });
    return record;
  }

  connect(body: Body): VaultRecord {
    const record = this.registry.add(checkNewVaultPath(body.path));
    this.deps.audit('vault_connect', record.id, { name: record.name });
    return record;
  }

  update(id: string, body: Body): VaultRecord {
    const record = this.registry.update(id, body);
    if (body.isDefault === true) this.registry.setDefault(id);
    this.deps.audit('vault_update', id, { agentRead: record.agentRead, agentWrite: record.agentWrite });
    return record;
  }

  /** Points a vault whose folder was moved outside Waystation at its new place. */
  async locate(id: string, body: Body): Promise<VaultRecord> {
    const record = this.registry.relocate(id, checkNewVaultPath(body.path));
    this.index.touch(`vault:${id}`);
    this.deps.audit('vault_locate', id, {});
    return record;
  }

  remove(id: string): void {
    const projects = this.linkedProjects(id);
    if (projects.length) fail(`${projects.map((project) => `"${project.title}"`).join(', ')} ${projects.length === 1 ? 'keeps its' : 'keep their'} notes in this vault. Choose another vault there first.`);
    this.registry.remove(id);
    this.open.delete(id);
    this.index.forget(`vault:${id}`);
    this.deps.audit('vault_disconnect', id, {});
  }

  assign(body: Body): void {
    const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value.slice(0, 1024) : undefined);
    const vaultId = body.vaultId === null ? null : text(body.vaultId);
    this.registry.assign({ agentId: text(body.agentId), folder: text(body.folder) }, vaultId, text(body.label) ?? text(body.folder) ?? '');
    this.deps.audit('vault_assign', text(body.agentId) ?? text(body.folder) ?? '', { vaultId: vaultId ?? null });
  }

  /** Moves the whole vault into another folder. */
  async move(id: string, body: Body): Promise<{ record: VaultRecord; isKnownToObsidian: boolean; leftover?: string }> {
    const from = this.vault(id).root;
    if (this.linkedProjects(id).some((project) => project.isBusy)) fail('A research agent is working in this vault. Wait for it, or stop it first.');
    if (await this.obsidian.isOpen(from)) fail('This vault is open in Obsidian. Close Obsidian, then move it.');
    // Checked again after the wait above, then held, so nothing writes to the old place meanwhile.
    this.vault(id);
    this.moving.add(id);
    try {
      const { path: to, isLeftover } = await moveVaultFolder(from, body.parent);
      const record = this.registry.relocate(id, to);
      this.deps.audit('vault_move', id, { name: record.name });
      const isKnownToObsidian = await this.obsidian.moved(from, to).catch((error: Error) => { console.error('[vaults]', error.message); return false; });
      return { record, isKnownToObsidian, ...(isLeftover ? { leftover: from } : {}) };
    } finally { this.moving.delete(id); }
  }

  openInObsidian(id: string, body: Body): Promise<{ added: boolean }> {
    const vault = this.vault(id);
    return this.obsidian.open(vault.root, body.file === undefined ? undefined : vault.resolveFile(body.file).rel);
  }

  // ---- files ----

  async files(id: string): Promise<VaultFile[]> {
    const scope = this.scope(id);
    await this.index.sync(scope, true);
    return this.index.files(scope.scope).slice(0, MAX_LISTED);
  }

  add(id: string, body: Body): { path: string } {
    const added = addFile(this.vault(id), uploadedFile(body), body.folder === undefined ? undefined : checkWriteFolder(body.folder));
    this.index.touch(`vault:${id}`);
    this.deps.audit('vault_add_file', id, { path: added.path });
    return added;
  }

  async moveFile(id: string, body: Body): Promise<{ path: string; vaultId: string }> {
    const target = this.registry.require(body.vaultId ?? id).id;
    const folder = body.folder === '' ? '' : checkWriteFolder(body.folder);
    const moved = await moveFile(this.vault(id), body.path, this.vault(target), folder);
    for (const vaultId of [id, target]) this.index.touch(`vault:${vaultId}`);
    this.deps.audit('vault_move_file', id, { path: moved.path, vaultId: target });
    return { ...moved, vaultId: target };
  }

  /** Finds a file by its path, or by its name alone as `[[links]]` do. */
  async resolveLink(id: string, raw: unknown): Promise<string> {
    const vault = this.vault(id);
    const wanted = typeof raw === 'string' ? raw.trim().replace(/\\/g, '/') : '';
    if (!wanted) return fail('Name a note or a paper.');
    const { abs, rel } = vault.resolveFile(wanted);
    if (existsSync(abs)) return rel;
    const name = basename(rel).toLowerCase();
    const match = (await this.files(id)).filter((file) => basename(file.path).toLowerCase() === name).sort((a, b) => a.path.length - b.path.length)[0];
    return match?.path ?? fail(`There is no "${basename(wanted)}" in this vault.`);
  }

  /** A note's text, or a paper's text with `[page N]` lines. */
  async read(id: string, raw: unknown, page?: number): Promise<{ path: string; title: string; kind: 'note' | 'pdf'; text: string }> {
    const path = await this.resolveLink(id, raw);
    const title = basename(path).replace(/\.(md|pdf)$/i, '');
    if (!/\.pdf$/i.test(path)) return { path, title, kind: 'note', text: this.vault(id).read(path).content };
    const scope = this.scope(id);
    await this.index.sync(scope);
    const text = this.index.textOf(scope.scope, path, page) ?? fail('That paper has not been read yet, or holds no readable text. Try again in a moment.');
    return { path, title, kind: 'pdf', text: text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}\n\n[cut here: ask for one page at a time]` : text };
  }

  search(id: string, query: unknown, limit?: unknown): Promise<PassageHit[]> {
    if (typeof query !== 'string' || !query.trim()) return Promise.reject(new VaultError('Enter something to search for.'));
    return this.index.search([this.scope(id)], query, { limit: typeof limit === 'number' ? limit : 10 }).then((hits) => hits.map(({ scope: _, ...hit }) => hit));
  }

  close(): void { this.index.close(); }
}
