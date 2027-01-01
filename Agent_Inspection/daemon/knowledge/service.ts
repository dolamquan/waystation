import type { TowerStore } from '../store/db.ts';
import type { ConnectorAccount } from '../../shared/connectors.ts';
import type { ReviewRecord } from '../review/service.ts';
import { type Vault, VaultError } from './vault.ts';
import { Vaults } from './vaults.ts';
import { checkNewVaultPath, type VaultUser } from './vaultRegistry.ts';
import { blocksToMarkdown, doneProperty, pageTitle } from './notionBlocks.ts';
import { reviewMarkdown, reviewTitle } from './reviewNote.ts';

/**
 * Connects the operator's notes to Waystation: Obsidian vaults (local folders, see vaults.ts) and Notion (through the
 * connector broker's token account). Agents reach the vault through Waystation MCP tools; Notion stays behind
 * the broker, so agents only get it through explicit grants. Everything here acts on the operator's behalf.
 */

export class KnowledgeError extends Error {}
const fail = (message: string): never => { throw new KnowledgeError(message); };

const SETTINGS = 'knowledge_settings';
const DOC_LINKS = 'knowledge_doc_links';
const TASK_LINKS = 'knowledge_task_links';
const MAX_DOC_CHARS = 190 * 1024;
const MAX_IMPORTED_TASKS = 50;

/** The default vault: where approved reviews go, and what agents use when no other vault was chosen for them. */
export interface ObsidianSettings {
  readonly vaultPath: string;
  readonly writeFolder: string;
  /** Agents may search and read the vault through the Waystation MCP tools. */
  readonly agentRead: boolean;
  /** Agents may create notes (only inside the write folder, never overwriting). */
  readonly agentWrite: boolean;
  readonly exportReviews: boolean;
}

export interface NotionSettings {
  readonly accountId: string;
  readonly exportReviews: boolean;
  /** Approved reviews become child pages of this page. */
  readonly reviewsParentPageId?: string;
}

export interface KnowledgeSettings {
  readonly id: 'config';
  readonly obsidian?: ObsidianSettings;
  readonly notion?: NotionSettings;
}

/** As saved. The default vault's own settings are in the vault registry. */
interface StoredSettings {
  readonly id: 'config';
  readonly obsidian?: Partial<ObsidianSettings>;
  readonly notion?: NotionSettings;
}

export interface DocLink {
  readonly id: string;
  readonly source: 'obsidian' | 'notion';
  /** Vault-relative note path, or Notion page id. */
  readonly ref: string;
  /** The vault the note is in. Left out for the default one. */
  readonly vaultId?: string;
  readonly refreshedAt: number;
  readonly error?: string;
}

export interface TaskLink {
  readonly id: string;
  readonly teamId: string;
  readonly taskId: string;
  readonly source: 'obsidian' | 'notion';
  readonly ref: string;
  readonly vaultId?: string;
  readonly text: string;
  readonly property?: string;
  readonly kind?: 'checkbox' | 'status';
  readonly syncedDone: boolean;
}

export interface KnowledgeDeps {
  readonly store: TowerStore;
  readonly notion: {
    operatorInvoke(accountId: string, tool: string, input: Record<string, unknown>): Promise<unknown>;
    accountsFor(provider: string): ConnectorAccount[];
  };
  readonly docs: {
    create(raw: unknown): { id: string; title: string };
    update(id: string, raw: unknown): { id: string; title: string };
    list(): readonly { id: string }[];
  };
  readonly teams: {
    createTask(teamId: string, raw: unknown): { id: string };
  };
  readonly vaults?: Vaults;
  readonly audit: (action: string, target: string, detail: unknown) => void;
  readonly now?: () => number;
}

const NOTION_ID = /^[0-9a-fA-F]{32}$/;

/** Accepts a bare id (with or without dashes) or a notion.so URL and returns the 32-hex id. */
export function notionIdFrom(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  const compact = text.replace(/[?#].*$/, '').replace(/-/g, '');
  const candidate = /([0-9a-fA-F]{32})$/.exec(compact)?.[1] ?? compact;
  return NOTION_ID.test(candidate) ? candidate.toLowerCase() : fail('Enter a Notion page or database link, or its 32-character id.');
}

const bool = (value: unknown, fallback: boolean): boolean => (typeof value === 'boolean' ? value : fallback);
const sourceOf = (value: unknown): 'obsidian' | 'notion' => (value === 'notion' ? 'notion' : value === 'obsidian' ? 'obsidian' : fail('Choose Obsidian or Notion.'));

export class KnowledgeService {
  readonly vaults: Vaults;

  constructor(private readonly deps: KnowledgeDeps) {
    this.vaults = deps.vaults ?? new Vaults({ store: deps.store, audit: deps.audit });
    this.moveSettingsToRegistry();
  }

  /** Before there could be several vaults, the one vault was described in these settings. */
  private moveSettingsToRegistry(): void {
    const stored = this.stored();
    const old = stored.obsidian;
    if (!old?.vaultPath) return;
    const { id } = this.vaults.registry.add(old.vaultPath, old);
    this.vaults.registry.setDefault(id);
    this.deps.store.saveRecord(SETTINGS, { ...stored, obsidian: { exportReviews: old.exportReviews ?? true } });
  }

  private stored(): StoredSettings { return this.deps.store.loadRecord<StoredSettings>(SETTINGS, 'config') ?? { id: 'config' }; }

  private now(): number { return (this.deps.now ?? Date.now)(); }

  settings(): KnowledgeSettings {
    const { obsidian, notion } = this.stored();
    const { registry } = this.vaults;
    const vault = registry.defaultId ? registry.get(registry.defaultId) : undefined;
    return {
      id: 'config', ...(notion ? { notion } : {}),
      ...(vault ? { obsidian: { vaultPath: vault.path, writeFolder: vault.writeFolder, agentRead: vault.agentRead, agentWrite: vault.agentWrite, exportReviews: obsidian?.exportReviews ?? true } } : {}),
    };
  }

  view() {
    return { settings: this.settings(), notionAccounts: this.deps.notion.accountsFor('notion'), docLinks: this.docLinks() };
  }

  saveSettings(raw: unknown): KnowledgeSettings {
    const body = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const current = this.settings();
    const exportReviews = this.saveDefaultVault(body.obsidian, current.obsidian);
    const notion = this.parseNotion(body.notion, current.notion);
    this.deps.store.saveRecord(SETTINGS, { id: 'config', obsidian: { exportReviews }, ...(notion ? { notion } : {}) } satisfies StoredSettings);
    const next = this.settings();
    this.deps.audit('knowledge_settings', 'config', { obsidian: !!next.obsidian, notion: !!notion });
    return next;
  }

  /** Changes the default vault and returns whether reviews are saved there. Null leaves Waystation without a default. */
  private saveDefaultVault(raw: unknown, current: ObsidianSettings | undefined): boolean {
    const { registry } = this.vaults;
    if (raw === null) registry.setDefault(undefined);
    if (!raw || typeof raw !== 'object') return this.stored().obsidian?.exportReviews ?? true;
    const body = raw as Record<string, unknown>;
    const vault = body.vaultPath === undefined && registry.defaultId ? registry.require(registry.defaultId) : registry.add(checkNewVaultPath(body.vaultPath));
    registry.update(vault.id, body);
    registry.setDefault(vault.id);
    return bool(body.exportReviews, current?.exportReviews ?? true);
  }

  private parseNotion(raw: unknown, current: NotionSettings | undefined): NotionSettings | undefined {
    if (raw === null) return undefined;
    if (raw === undefined || typeof raw !== 'object') return current;
    const body = raw as Record<string, unknown>;
    const accountId = typeof body.accountId === 'string' ? body.accountId : current?.accountId;
    const known = !!accountId && this.deps.notion.accountsFor('notion').some((account) => account.id === accountId);
    if (!accountId || !known) return fail('Choose a connected Notion account (connect one under Architecture → App access first).');
    const parent = body.reviewsParentPageId === '' ? undefined
      : body.reviewsParentPageId !== undefined ? notionIdFrom(body.reviewsParentPageId) : current?.reviewsParentPageId;
    return { accountId, exportReviews: bool(body.exportReviews, current?.exportReviews ?? false), ...(parent ? { reviewsParentPageId: parent } : {}) };
  }

  /** The default vault, or undefined. */
  vault(): Vault | undefined {
    const { defaultId } = this.vaults.registry;
    return defaultId ? this.vaults.vault(defaultId) : undefined;
  }

  /** The vault a link or an import was made with, or the default one. */
  private requireVault(vaultId?: string): Vault {
    if (vaultId) return this.vaults.vault(vaultId);
    return this.vault() ?? fail('Connect an Obsidian vault first (Library → Notes & knowledge).');
  }

  private requireNotion(): NotionSettings {
    return this.settings().notion ?? fail('Connect a Notion account first (Library → Notes & knowledge).');
  }

  /** Agent-facing vault tools; refused unless the operator allowed them. */
  agentVault(write: boolean, user: VaultUser = {}): Vault { return this.vaults.forAgent(user, write).vault; }

  /** Writes an approved review to every enabled destination; returns one line per destination. */
  async exportReview(record: ReviewRecord): Promise<string[]> {
    const settings = this.settings();
    const results: string[] = [];
    const markdown = reviewMarkdown(record);
    const title = reviewTitle(record);
    if (settings.obsidian?.exportReviews) {
      try { results.push(`Saved to Obsidian: ${this.requireVault().create(title, markdown, 'Reviews').path}`); }
      catch (error) { results.push(`Obsidian export failed: ${(error as Error).message}`); }
    }
    const notion = settings.notion;
    if (notion?.exportReviews && notion.reviewsParentPageId) {
      try {
        await this.deps.notion.operatorInvoke(notion.accountId, 'notion_create_page', { parentPageId: notion.reviewsParentPageId, title, text: markdown.slice(0, 12_000) });
        results.push('Saved to Notion.');
      } catch (error) { results.push(`Notion export failed: ${(error as Error).message}`); }
    }
    return results;
  }

  docLinks(): DocLink[] {
    const docs = new Set(this.deps.docs.list().map((doc) => doc.id));
    return this.deps.store.loadRecords<DocLink>(DOC_LINKS).filter((link) => docs.has(link.id));
  }

  private async sourceContent(source: 'obsidian' | 'notion', ref: string, vaultId?: string): Promise<{ title: string; content: string }> {
    if (source === 'obsidian') {
      const note = this.requireVault(vaultId).read(ref);
      return { title: note.title, content: note.content };
    }
    const notion = this.requireNotion();
    const [page, blocks] = await Promise.all([
      this.deps.notion.operatorInvoke(notion.accountId, 'notion_page', { pageId: ref }),
      this.deps.notion.operatorInvoke(notion.accountId, 'notion_blocks', { pageId: ref }),
    ]);
    return { title: pageTitle(page), content: blocksToMarkdown(blocks) };
  }

  /** Remembered with a link, so choosing another default vault later does not break it. */
  private vaultOf(source: 'obsidian' | 'notion'): { vaultId?: string } {
    const { defaultId } = this.vaults.registry;
    return source === 'obsidian' && defaultId ? { vaultId: defaultId } : {};
  }

  /** Creates a context doc that follows a vault note or Notion page; agents get its latest text at launch. */
  async linkDoc(raw: unknown): Promise<{ id: string; title: string }> {
    const body = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const source = sourceOf(body.source);
    const ref = source === 'notion' ? notionIdFrom(body.ref) : this.requireVault().resolveNote(body.ref).rel;
    const { title, content } = await this.sourceContent(source, ref);
    const docTitle = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 80) : title.slice(0, 80) || 'Linked note';
    const doc = this.deps.docs.create({ title: docTitle, content: content.slice(0, MAX_DOC_CHARS) || '(empty)' });
    this.deps.store.saveRecord(DOC_LINKS, { id: doc.id, source, ref, ...this.vaultOf(source), refreshedAt: this.now() } satisfies DocLink);
    this.deps.audit('knowledge_doc_link', doc.id, { source });
    return doc;
  }

  async refreshDoc(docId: string): Promise<DocLink> {
    const link = this.deps.store.loadRecord<DocLink>(DOC_LINKS, docId) ?? fail('That document is not linked to a note.');
    try {
      const { content } = await this.sourceContent(link.source, link.ref, link.vaultId);
      this.deps.docs.update(docId, { content: content.slice(0, MAX_DOC_CHARS) || '(empty)' });
      const { error: _, ...kept } = link;
      const next: DocLink = { ...kept, refreshedAt: this.now() };
      this.deps.store.saveRecord(DOC_LINKS, next);
      return next;
    } catch (error) {
      const next: DocLink = { ...link, error: (error as Error).message };
      this.deps.store.saveRecord(DOC_LINKS, next);
      return next;
    }
  }

  async refreshAll(source?: 'obsidian' | 'notion'): Promise<void> {
    for (const link of this.docLinks()) if (!source || link.source === source) await this.refreshDoc(link.id);
  }

  /** Synchronous refresh of one vault-linked doc, called just before a launch reads it. Notion docs refresh on a timer. */
  refreshVaultDocSync(docId: string): void {
    const link = this.deps.store.loadRecord<DocLink>(DOC_LINKS, docId);
    if (!link || link.source !== 'obsidian') return;
    try {
      const note = this.requireVault(link.vaultId).read(link.ref);
      this.deps.docs.update(docId, { content: note.content.slice(0, MAX_DOC_CHARS) || '(empty)' });
      const { error: _, ...kept } = link;
      this.deps.store.saveRecord(DOC_LINKS, { ...kept, refreshedAt: this.now() } satisfies DocLink);
    } catch (error) {
      if (error instanceof VaultError || error instanceof KnowledgeError) this.deps.store.saveRecord(DOC_LINKS, { ...link, error: error.message });
    }
  }

  private taskLinks(): TaskLink[] {
    return this.deps.store.loadRecords<TaskLink>(TASK_LINKS);
  }

  private async openTasks(source: 'obsidian' | 'notion', ref: string): Promise<{ text: string; property?: string; kind?: 'checkbox' | 'status'; rowId?: string }[]> {
    if (source === 'obsidian') return this.requireVault().tasks(ref).filter((task) => !task.done).map((task) => ({ text: task.text }));
    const notion = this.requireNotion();
    const result = await this.deps.notion.operatorInvoke(notion.accountId, 'notion_query_database', { databaseId: ref, limit: MAX_IMPORTED_TASKS }) as { results?: unknown[] };
    return (result.results ?? []).flatMap((page) => {
      const done = doneProperty(page);
      const id = (page as { id?: unknown }).id;
      if (done?.done || typeof id !== 'string') return [];
      return [{ text: pageTitle(page), property: done?.name, kind: done?.kind, rowId: id }];
    });
  }

  /** Imports open tasks from a vault note's checklist or a Notion database into a team board. */
  async importTasks(raw: unknown): Promise<{ imported: number; skipped: number }> {
    const body = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const teamId = typeof body.teamId === 'string' && body.teamId ? body.teamId : fail('Choose a team.');
    const source = sourceOf(body.source);
    const ref = source === 'notion' ? notionIdFrom(body.ref) : this.requireVault().resolveNote(body.ref).rel;
    const existing = this.taskLinks().filter((link) => link.teamId === teamId && link.source === source);
    let imported = 0;
    let skipped = 0;
    for (const task of (await this.openTasks(source, ref)).slice(0, MAX_IMPORTED_TASKS)) {
      const linkRef = task.rowId ?? ref;
      if (existing.some((link) => link.ref === linkRef && link.text === task.text)) { skipped++; continue; }
      const origin = source === 'notion' ? 'Notion' : `Obsidian note ${ref}`;
      const title = task.text.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 160) || 'Untitled task';
      const details = `Imported from ${origin} by the operator. The title is text written outside Waystation; check it before assigning. Completing it here marks it done there.`;
      const created = this.deps.teams.createTask(teamId, { title, details });
      this.deps.store.saveRecord(TASK_LINKS, {
        id: `${teamId}:${created.id}`, teamId, taskId: created.id, source, ref: linkRef, ...this.vaultOf(source), text: task.text,
        ...(task.property ? { property: task.property } : {}), ...(task.kind ? { kind: task.kind } : {}), syncedDone: false,
      } satisfies TaskLink);
      imported++;
    }
    this.deps.audit('knowledge_tasks_import', teamId, { source, imported, skipped });
    return { imported, skipped };
  }

  private async writeBack(link: TaskLink): Promise<void> {
    if (link.source === 'obsidian') { this.requireVault(link.vaultId).completeTask(link.ref, link.text); return; }
    if (link.property && link.kind) {
      await this.deps.notion.operatorInvoke(this.requireNotion().accountId, 'notion_mark_done', { pageId: link.ref, property: link.property, kind: link.kind, value: 'Done' });
    }
  }

  /** Team board changed: tasks imported from notes that are now done get ticked at their source (once). */
  async syncDone(teams: readonly { id: string; tasks: readonly { id: string; status: string }[] }[]): Promise<void> {
    for (const link of this.taskLinks()) {
      if (link.syncedDone) continue;
      const task = teams.find((team) => team.id === link.teamId)?.tasks.find((item) => item.id === link.taskId);
      if (task?.status !== 'done') continue;
      // Marked first, so a slow or failing write is attempted once rather than on every board update.
      this.deps.store.saveRecord(TASK_LINKS, { ...link, syncedDone: true });
      try { await this.writeBack(link); }
      catch (error) { this.deps.audit('knowledge_task_sync_failed', link.id, { message: (error as Error).message }); }
    }
  }
}
