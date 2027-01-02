import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { takeQuotes } from '../../shared/evidence.ts';
import { NOTE_PROPERTIES } from '../../shared/researchNote.ts';
import { researchSegments } from '../../shared/researchText.ts';
import type { LibraryHit } from '../../shared/vaults.ts';
import type { Vaults } from '../knowledge/vaults.ts';
import {
  citable, isWebPage, RESEARCH_TASKS, RESEARCH_VENDORS, scopeOf, splitCitations, type PaperResult, type ResearchAgentState, type ResearchNote, type ResearchProject, type ResearchScope, type ResearchSnapshot,
  type ResearchSource, type ResearchTaskId,
} from '../../shared/research.ts';
import type { Agent, AgentEvent } from '../domain/types.ts';
import type { ResearchAccess } from '../managed/types.ts';
import { LibraryInputError } from '../library/types.ts';
import { isValidModelName } from '../managed/modelName.ts';
import type { TowerStore } from '../store/db.ts';
import { AttachmentError, readImageBase64, saveImages, sniffImage, withImageRefs } from '../managed/attachments.ts';
import { paths } from '../config.ts';
import type { ConnectorBroker } from '../connectors/broker.ts';
import { DocEdits } from './docEdits.ts';
import { plainText } from './extract.ts';
import { searchPapers, type Fetcher } from './fetchSource.ts';
import { GoogleDocs, googleLink } from './googleDocs.ts';
import { ProjectFiles } from './projectFiles.ts';
import { passagesText, ProjectLibrary } from './projectLibrary.ts';
import { RESEARCH_INSTRUCTIONS, researchPrompt } from './prompts.ts';
import { addressOf, readFile, readLink, type NewSource } from './sourceContent.ts';
import { keepImage, webTools } from './webTools.ts';

export interface ResearchHost {
  readonly store: TowerStore;
  /** Folder holding one folder per project. */
  readonly root: string;
  /** The agent if it is running (or just ended), and its saved record otherwise. */
  readonly liveAgent: (id: string) => Agent | undefined;
  readonly savedAgent: (id: string) => Agent | undefined;
  readonly launch: (request: Record<string, unknown>, agentId: string, access: ResearchAccess) => Agent;
  readonly instruct: (agentId: string, text: string) => Promise<unknown>;
  /** Changes a running agent's model from its next message. */
  readonly setModel: (agentId: string, model: string) => Promise<void>;
  readonly stop: (agentId: string) => Promise<void>;
  /** The default Obsidian vault, when there is one: where a note goes that is copied from a project without a vault. */
  readonly vault: () => { create(title: string, content: string, subfolder?: string): { path: string } } | undefined;
  readonly vaults?: Vaults;
  /** Holds the operator's Google sign-in. */
  readonly connectors?: ConnectorBroker;
  readonly audit: (action: string, target: string, detail: unknown) => void;
  readonly send?: Fetcher;
}

type Body = Record<string, unknown>;

const MAX_PROJECTS = 200;
const MAX_SOURCES = 100;
const MAX_ASK_CHARS = 6000;
/** Passages found for a question and sent along with it, so that many answers need no searching. */
const PASSAGES_WITH_QUESTION = 6;
const MAX_LINKED_DOCS = 3;
const TABLE = 'research_projects';

const line = (raw: unknown, max: number): string => (typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const fail = (message: string): never => { throw new LibraryInputError(message); };

/** For a copy outside the project, where its pictures and visuals are not: each is named instead. The rest stays as written. */
function withoutPictures(content: string): string {
  let text = content;
  for (const { kind, source } of researchSegments(content)) {
    if (kind === 'visual' || kind === 'image' || kind === 'document') text = text.replace(source, () => `*${/^\s*!\[(.*)\]\([^()]*\)\s*$/.exec(source)?.[1] || 'Picture'} (picture, in Waystation)*`);
  }
  // A picture straight from the web would be asked for by whatever opens the copy, and its address can carry text.
  return text.replace(/!\[([^\]\n]*)\]\((https?:[^)\s]*)\)/gi, '[$1]($2)');
}

/** Research projects: their sources, notes and conversation. A coding agent does the thinking; no API key is used. */
export class ResearchService {
  /** Which project each research agent works for, to file its replies. */
  private readonly owners: Map<string, string>;
  private readonly library: ProjectLibrary;
  /** Projects whose notes are on their way to another folder. */
  private readonly relinking = new Set<string>();
  /** Projects whose current question may use the web. Not saved: after a restart nothing may until the next question. */
  private readonly webTurns = new Set<string>();
  private readonly asking = new Set<string>();
  readonly google: GoogleDocs;
  /** Google documents in the chat. */
  readonly docs: DocEdits;

  constructor(private readonly host: ResearchHost) {
    this.owners = new Map(this.list().flatMap((project) => (project.agentId ? [[project.agentId, project.id] as const] : [])));
    this.library = new ProjectLibrary(host.root, host.vaults);
    this.google = new GoogleDocs(host.connectors, host.root, host.send);
    this.docs = new DocEdits({
      project: (id) => this.project(id), update: (id, change) => this.update(id, change), google: this.google, audit: host.audit, send: host.send,
      refresh: (id, sourceId) => this.refreshSource(id, sourceId),
      show: (id, edit) => this.own(this.project(id)).appendMessage({ ts: Date.now(), role: 'agent', text: edit.summary, docEdit: edit.id }),
    });
    if (host.vaults) host.vaults.linkedProjects = (vaultId) => this.list().filter((project) => project.vaultId === vaultId)
      .map((project) => ({ id: project.id, title: project.title, isBusy: this.isBusy(project) || this.relinking.has(project.id) }));
  }

  list(): ResearchProject[] {
    return this.host.store.loadRecords<ResearchProject>(TABLE).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private project(id: string): ResearchProject {
    return this.host.store.loadRecord<ResearchProject>(TABLE, id) ?? fail('That research project no longer exists.');
  }

  /** Sources, visuals and the conversation: these stay usable while a vault is away. */
  private own(project: ResearchProject): ProjectFiles { return this.library.own(project); }
  private files(project: ResearchProject): ProjectFiles {
    if (this.relinking.has(project.id)) return fail('The notes are being moved to another vault. Try again in a moment.');
    return this.library.files(project);
  }

  private isBusy(project: ResearchProject): boolean {
    const status = project.agentId ? this.host.liveAgent(project.agentId)?.status : undefined;
    return status === 'busy' || status === 'waiting';
  }

  /** Applies a change to the latest saved record: other requests may have saved while this one was downloading. */
  private update(id: string, change: (current: ResearchProject) => Partial<ResearchProject>): ResearchProject {
    const current = this.project(id);
    const next = { ...current, ...change(current), updatedAt: Date.now() };
    this.host.store.saveRecord(TABLE, next);
    return next;
  }

  create(body: Body): ResearchProject {
    if (this.list().length >= MAX_PROJECTS) fail(`Waystation keeps up to ${MAX_PROJECTS} research projects. Delete one you no longer need.`);
    const now = Date.now();
    const project: ResearchProject = {
      id: randomUUID(), title: line(body.title, 120) || fail('Name the research project.'), question: line(body.question, 1000),
      createdAt: now, updatedAt: now, sources: [], nextSource: 1,
    };
    this.files(project).create();
    this.own(project).writeIndex(project);
    this.host.store.saveRecord(TABLE, project);
    this.host.audit('research_create', project.id, { title: project.title });
    return project;
  }

  edit(id: string, body: Body): ResearchProject {
    const project = this.update(id, (current) => ({
      title: body.title === undefined ? current.title : line(body.title, 120) || fail('Name the research project.'),
      question: body.question === undefined ? current.question : line(body.question, 1000),
    }));
    this.own(project).writeIndex(project);
    return project;
  }

  async remove(id: string): Promise<void> {
    const project = this.project(id);
    if (this.relinking.has(id)) fail('The notes are being moved to another vault. Try again in a moment.');
    await this.endAgent(project);
    // Notes kept in a vault stay there.
    await new ProjectFiles(join(this.host.root, id)).remove();
    this.host.store.deleteRecord(TABLE, id);
    this.library.forget(id);
    this.host.audit('research_delete', id, { title: project.title, sources: project.sources.length });
  }

  snapshot(id: string): ResearchSnapshot {
    const project = this.project(id);
    const own = this.own(project);
    const shared = { project, messages: own.messages(), agent: this.agentState(project), canExport: !!this.host.vaults?.registry.defaultId };
    try { return { ...shared, notes: this.files(project).notes() }; }
    catch (error) {
      if (!project.vaultId || !(error instanceof LibraryInputError)) throw error;
      return { ...shared, notes: [], vaultProblem: error.message };
    }
  }

  private agentState(project: ResearchProject): ResearchAgentState | undefined {
    if (!project.agentId) return undefined;
    const agent = this.host.liveAgent(project.agentId);
    const status = agent?.status === 'idle' || agent?.status === 'waiting' || agent?.status === 'busy' ? agent.status : 'stopped';
    return { id: project.agentId, vendor: project.vendor ?? agent?.vendor ?? 'claude', model: agent?.model ?? project.model, status, activity: status === 'busy' ? agent?.currentActivity : undefined,
      error: status === 'busy' || status === 'waiting' ? undefined : agent?.lastError };
  }

  // ---- sources ----

  papers(query: unknown): Promise<PaperResult[]> { return searchPapers(query, this.host.send); }

  async addSource(id: string, body: Body): Promise<ResearchSource> {
    if (this.project(id).sources.length >= MAX_SOURCES) fail(`A project holds up to ${MAX_SOURCES} sources.`);
    const found = body.vaultFile ? await this.fromVault(id, body.vaultFile) : body.file ? await this.fromFile(body.file as Body) : body.webPage ? this.fromWebPage(id, body.webPage) : body.url ? await this.fromUrl(id, body.url) : this.fromText(body);
    // A new, empty Google document is somewhere to write.
    if (!found.extracted.chars && !found.pdf && !found.googleDoc) fail('No readable text was found there. Save it as a PDF, or paste the text.');
    // The id is taken only now, in one step with saving, so sources added at the same time never share one.
    const current = this.project(id);
    if (current.sources.length >= MAX_SOURCES) fail(`A project holds up to ${MAX_SOURCES} sources.`);
    if (found.url) this.refuseDuplicate(current, found.url);
    const { extracted, pdf, pictures = [], ...details } = found;
    const source: ResearchSource = { ...details, id: `S${current.nextSource}`, title: line(body.title, 300) || details.title, chars: extracted.chars, addedAt: Date.now(),
      ...(extracted.pages ? { pages: extracted.pages } : {}) };
    this.own(current).writeSource(source.id, extracted.text, pdf);
    this.own(current).writePictureList(source.id, pictures);
    this.library.touch(id);
    const project = this.update(id, ({ sources, nextSource }) => ({ sources: [...sources, source], nextSource: nextSource + 1 }));
    this.own(project).writeIndex(project);
    this.host.audit('research_source_add', id, { source: source.id, kind: source.kind });
    return source;
  }

  private refuseDuplicate(project: ResearchProject, url: string): void {
    const same = project.sources.find((source) => source.url === url);
    if (same) fail(`That is already here as ${same.id}: ${same.title}`);
  }

  private async fromUrl(projectId: string, raw: unknown): Promise<NewSource> {
    this.refuseDuplicate(this.project(projectId), addressOf(raw));
    return readLink(raw, this.host.send, (link) => this.google.read(link));
  }

  /** A page the agent opened becomes a source as it was read. The page stays too: earlier answers cite it. */
  private fromWebPage(projectId: string, pageId: unknown): NewSource {
    const project = this.project(projectId);
    const { id, title, kind, url, authors, year, chars, pages, googleDoc } = project.webPages?.find((page) => page.id === pageId) ?? fail('That web page is no longer in this project.');
    const own = this.own(project);
    return { extracted: { text: own.sourceText(id), chars, pages }, title, kind, url, authors, year, pictures: own.pictureList(id), ...(googleDoc ? { googleDoc } : {}), ...(kind === 'pdf' ? { pdf: own.sourcePdf(id) } : {}) };
  }

  /** Reads a Google document again, after it was edited there. */
  async refreshSource(id: string, sourceId: string): Promise<ResearchSource> {
    const link = googleLink(this.source(this.project(id), sourceId).url) ?? fail('Only Google documents can be updated.');
    const { extracted } = await this.google.read(link);
    if (!extracted.chars) fail('That document is empty now, so the text here was kept.');
    const project = this.update(id, ({ sources }) => ({ sources: sources.map((item) => (item.id === sourceId ? { ...item, chars: extracted.chars } : item)) }));
    const source = this.source(project, sourceId);
    this.own(project).writeSource(sourceId, extracted.text);
    this.library.touch(id);
    return source;
  }

  private async fromVault(id: string, raw: unknown): Promise<NewSource> {
    const { name, bytes, vaultId, path } = await this.library.vaultFile(raw);
    const same = this.project(id).sources.find((source) => source.vaultId === vaultId && source.vaultPath === path);
    if (same) fail(`That is already here as ${same.id}: ${same.title}`);
    return { ...await readFile(name, bytes), vaultId, vaultPath: path };
  }

  private fromFile(file: Body): Promise<NewSource> {
    return readFile(line(file.name, 300) || 'Untitled', typeof file.data === 'string' ? Buffer.from(file.data, 'base64') : Buffer.alloc(0));
  }

  private fromText(body: Body): NewSource {
    if (typeof body.text !== 'string' || !body.text.trim()) fail('Add a link, a file or some text.');
    return { extracted: plainText(body.text as string), kind: 'text', title: line(body.title, 300) || fail('Give the text a title.') };
  }

  private source(project: ResearchProject, sourceId: string): ResearchSource {
    return citable(project).find((source) => source.id === sourceId) ?? fail('That source is no longer in this project.');
  }

  readSource(id: string, sourceId: string): { source: ResearchSource; text: string } {
    const project = this.project(id);
    const source = this.source(project, sourceId);
    return { source, text: this.own(project).sourceText(source.id) };
  }

  readPdf(id: string, sourceId: string): { data: string } {
    const project = this.project(id);
    const source = this.source(project, sourceId);
    if (source.kind !== 'pdf') fail('That source has no PDF.');
    return { data: this.own(project).sourcePdf(source.id).toString('base64') };
  }

  renameSource(id: string, sourceId: string, title: unknown): ResearchProject {
    const name = line(title, 300) || fail('Give the source a title.');
    this.source(this.project(id), sourceId);
    const rename = (source: ResearchSource) => (source.id === sourceId ? { ...source, title: name } : source);
    const project = this.update(id, ({ sources, webPages }) => ({ sources: sources.map(rename), webPages: webPages?.map(rename) }));
    this.own(project).writeIndex(project);
    return project;
  }

  removeSource(id: string, sourceId: string): ResearchProject {
    this.source(this.project(id), sourceId);
    const others = (source: ResearchSource) => source.id !== sourceId;
    const project = this.update(id, ({ sources, webPages }) => ({ sources: sources.filter(others), webPages: webPages?.filter(others) }));
    this.own(project).writeIndex(project);
    this.own(project).removeSource(sourceId);
    this.host.audit('research_source_delete', id, { source: sourceId });
    return project;
  }

  // ---- the vault ----

  /** Keeps the project's notes in a vault from now on, or back in the project with null. */
  async setVault(id: string, vaultId: string | null): Promise<ResearchProject> {
    const project = this.project(id);
    if ((project.vaultId ?? null) === vaultId && !this.library.isGone(project)) return project;
    if (this.isBusy(project)) fail('The research agent is still working. Wait for it, or stop it first.');
    if (this.relinking.has(id)) fail('The notes are already being moved.');
    this.relinking.add(id);
    try {
      const link = await this.library.relink(project, vaultId);
      this.host.audit('research_vault', id, { vaultId });
      return this.update(id, () => ({ vaultId: undefined, vaultFolder: undefined, ...link }));
    } finally { this.relinking.delete(id); }
  }

  saveSourceToVault(id: string, sourceId: string): ResearchSource {
    const project = this.project(id);
    const source = this.source(project, sourceId);
    if (isWebPage(source)) fail('Add this page as a source first.');
    if (source.vaultPath) fail('This source is already in a vault.');
    const vaultId = project.vaultId ?? this.host.vaults?.registry.defaultId ?? fail('Choose a vault for this project first.');
    const { path } = this.library.saveSource(project, source, vaultId);
    this.update(id, ({ sources }) => ({ sources: sources.map((item) => (item.id === sourceId ? { ...item, vaultId, vaultPath: path } : item)) }));
    this.host.audit('research_source_to_vault', id, { source: sourceId, path });
    return { ...source, vaultId, vaultPath: path };
  }

  searchLibrary(id: string, query: unknown): Promise<LibraryHit[]> {
    return this.library.search(this.project(id), line(query, 300), { limit: 20, prefix: true });
  }

  // ---- notes ----

  note(id: string, noteId: string): ResearchNote { return this.files(this.project(id)).note(noteId); }
  createNote(id: string, body: Body): ResearchNote { return this.files(this.project(id)).createNote(body.title, body.content); }
  saveNote(id: string, noteId: string, body: Body): ResearchNote { return this.files(this.project(id)).saveNote(noteId, body.content, body.revision); }

  removeNote(id: string, noteId: string): void {
    this.files(this.project(id)).removeNote(noteId);
    this.host.audit('research_note_delete', id, { note: noteId });
  }

  /** Copies a note into the operator's Obsidian vault, with the sources it cites listed at the end. */
  exportNote(id: string, noteId: string): { path: string } {
    const project = this.project(id);
    const note = this.files(project).note(noteId);
    const vault = this.host.vault() ?? fail('Connect an Obsidian vault first (Library → Notes & knowledge).');
    const created = vault.create(note.title, this.withSourceList(project, withoutPictures(note.content)), 'Research');
    this.host.audit('research_note_export', id, { path: created.path });
    return created;
  }

  private withSourceList(project: ResearchProject, content: string): string {
    const ids = new Set(splitCitations(takeQuotes(content).text).map((part) => part.source));
    const cited = citable(project).filter((source) => ids.has(source.id));
    const list = cited.map((source) => `- [${source.id}] ${[source.title, source.authors, source.year, source.url].filter(Boolean).join(', ')}`).join('\n');
    return cited.length ? `${content.trimEnd()}\n\n## Sources\n\n${list}\n` : content;
  }

  /** Makes a Google Doc of a note. What only Waystation can draw is named instead. */
  async noteToGoogle(id: string, noteId: string): Promise<{ url: string }> {
    const project = this.project(id);
    const note = this.files(project).note(noteId);
    const saved = await this.google.save(note.title, this.withSourceList(project, withoutPictures(note.content.replace(NOTE_PROPERTIES, ''))));
    this.host.audit('research_note_google', id, { note: noteId });
    return saved;
  }

  image(id: string, imageId: string): { data: string; type: string; pageUrl?: string } {
    const project = this.project(id);
    const image = project.images?.find((item) => item.id === imageId) ?? fail('That picture is not in this project.');
    const bytes = this.own(project).image(image.file);
    return { data: bytes.toString('base64'), type: sniffImage(bytes) ?? fail('That picture is damaged.'), pageUrl: image.pageUrl };
  }

  visual(id: string, visualId: string): string { return this.own(this.project(id)).visual(visualId); }

  // ---- conversation ----

  /** One question at a time: what it may use is set before its agent is at work. */
  async ask(id: string, body: Body): Promise<void> {
    if (this.asking.has(id)) fail('Another question is being sent. Wait for it.');
    this.asking.add(id);
    try {
      const linked = await this.addLinkedDocs(id, body.text);
      await this.send(id, { ...body, sourceIds: [...Array.isArray(body.sourceIds) ? body.sourceIds : [], ...linked.ids] }, linked.problems);
    } finally { this.asking.delete(id); }
  }

  /** A Google Doc whose link the operator writes in a question is what the question is about, so it becomes a source. Links in quoted text do not count. */
  private async addLinkedDocs(id: string, text: unknown): Promise<{ readonly ids: readonly string[]; readonly problems: readonly string[] }> {
    if (typeof text !== 'string' || text.length > MAX_ASK_CHARS || this.isBusy(this.project(id))) return { ids: [], problems: [] };
    const own = text.split('\n').filter((part) => !part.trimStart().startsWith('>')).join('\n');
    const urls = new Set([...own.matchAll(/https:\/\/docs\.google\.com\/[^\s<>()"'\]]+/gi)].flatMap(([raw]) => googleLink(raw)?.url ?? []));
    const ids: string[] = [];
    const problems: string[] = [];
    for (const url of [...urls].slice(0, MAX_LINKED_DOCS)) {
      // The question is still worth sending: the agent passes the reason on.
      try { ids.push((this.project(id).sources.find((source) => source.url === url) ?? await this.addSource(id, { url })).id); }
      catch (error) { problems.push(`${url}: ${(error as Error).message}`); }
    }
    return { ids, problems };
  }

  private async send(id: string, body: Body, linkProblems: readonly string[]): Promise<void> {
    const project = this.project(id);
    const files = this.files(project);
    const task = body.task === undefined ? undefined : RESEARCH_TASKS.find((item) => item.id === body.task) ?? fail('Unknown research task.');
    const typed = typeof body.text === 'string' ? body.text.trim() : '';
    const hasImages = Array.isArray(body.images) && body.images.length > 0;
    const text = typed || (hasImages && !task ? 'What does this picture show, and how does it relate to the research question?' : '');
    if (!text && !task) fail('Ask a question first.');
    const scope = body.scope === undefined ? scopeOf(project) : body.scope === 'web' || body.scope === 'sources' ? body.scope as ResearchScope : fail('Choose what the answer may use.');
    // Finding sources is a web search, whatever other questions may use.
    const usesWeb = scope === 'web' || task?.id === 'find';
    if (text.length > MAX_ASK_CHARS) fail(`Keep a message under ${MAX_ASK_CHARS} characters. Longer text can be added as a source.`);
    const wanted = Array.isArray(body.sourceIds) ? body.sourceIds : [];
    const sourceIds = project.sources.map((source) => source.id).filter((sourceId) => wanted.includes(sourceId));
    if (task && sourceIds.length < task.minSources) fail(`Select ${task.minSources === 1 ? 'a source' : `at least ${task.minSources} sources`} for "${task.label}".`);
    if (task?.id === 'review' && !project.sources.length) fail('Add sources before asking for a review.');
    const noteId = typeof body.noteId === 'string' && files.notes().some((note) => note.id === body.noteId) ? body.noteId : undefined;
    const passages = task ? [] : await this.library.search(project, text, { limit: PASSAGES_WITH_QUESTION, isForAgent: true, scope });
    const request = researchPrompt({ text, usesWeb, task: task?.id as ResearchTaskId | undefined, question: project.question, sourceIds, noteId, passages: passagesText(passages), docEdits: project.docEdits, linkProblems });

    const live = project.agentId ? this.host.liveAgent(project.agentId) : undefined;
    if (this.isBusy(project)) fail('The research agent is still working. Wait for it, or stop it first.');
    // No model named means the conversation keeps the one it is on.
    const model = line(body.model, 200) || undefined;
    if (model && !isValidModelName(model)) fail('Model name looks invalid.');
    // Projects made before visuals existed have no folder for them, and Copilot does not create one.
    files.create();
    const sent = this.savePictures(body.images);
    const images = sent.map((image) => keepImage(this.projectAccess(id), Buffer.from(readImageBase64(image), 'base64')).id);
    const prompt = withImageRefs(request, sent);
    // Before the agent starts: its first call can come while this is still running.
    if (usesWeb) this.webTurns.add(id); else this.webTurns.delete(id);
    if (live && live.status !== 'stopped') {
      if (model) {
        await this.host.setModel(live.id, model);
        this.update(id, () => ({ model }));
      }
      await this.host.instruct(live.id, prompt);
    } else this.startAgent(project, body, model, prompt);
    const shown = [task && `${task.label}${sourceIds.length ? `: ${sourceIds.join(', ')}` : ''}`, text].filter(Boolean).join('\n');
    files.appendMessage({ ts: Date.now(), role: 'you', text: shown, ...(images.length ? { images } : {}) });
    this.update(id, () => ({ scope }));
  }

  private savePictures(raw: unknown) {
    try { return saveImages(raw, paths.attachmentsDir); }
    catch (error) { throw error instanceof AttachmentError ? new LibraryInputError(error.message) : error; }
  }

  /** The project as its web tools see it: always the latest record. */
  private projectAccess(id: string) {
    return { project: () => this.project(id), files: () => this.own(this.project(id)), update: (change: (current: ResearchProject) => Partial<ResearchProject>) => this.update(id, change) };
  }

  /** Starts a conversation, or picks the saved one up again under the same agent id. */
  private startAgent(project: ResearchProject, body: Body, wanted: string | undefined, prompt: string): void {
    const saved = project.agentId ? this.host.savedAgent(project.agentId) : undefined;
    const sessionId = saved?.sessionId;
    // The saved agent knows a change made outside this tab (/model); its name can be shorter than the one asked for ("[1m]").
    const isSame = !saved?.model || project.model === 'auto' || project.model?.startsWith(saved.model);
    const model = wanted ?? (sessionId ? (isSame ? project.model : saved?.model) : undefined);
    const vendor = sessionId ? project.vendor ?? 'claude' : line(body.vendor, 80) || 'claude';
    if (!RESEARCH_VENDORS.includes(vendor)) fail('Research runs on Claude or Copilot, whose access Waystation can limit to the project.');
    const agentId = sessionId && project.agentId ? project.agentId : `managed:${randomUUID()}`;
    // Known before launch: the first events can arrive while the launch call is still running.
    this.owners.set(agentId, project.id);
    try {
      this.host.launch({
        vendor, model, cwd: join(this.host.root, project.id), name: `Research: ${project.title}`.slice(0, 80), prompt,
        appendSystemPrompt: RESEARCH_INSTRUCTIONS, toolPolicy: 'research', ...(sessionId ? { resumeSessionId: sessionId, fork: false } : {}),
      }, agentId, {
        tools: [...this.library.agentTools(() => this.project(project.id), () => this.webTurns.has(project.id)), ...webTools({
          ...this.projectAccess(project.id), mayUseWeb: () => this.webTurns.has(project.id), touch: () => this.library.touch(project.id), send: this.host.send,
          read: (sourceId, page) => this.library.readSource(this.project(project.id), sourceId, page),
        }), ...this.docs.tools(project.id)],
        mayUseWeb: () => this.webTurns.has(project.id),
        notesRoot: () => this.library.notesFolder(this.project(project.id)),
      });
    } catch (error) {
      if (agentId !== project.agentId) this.owners.delete(agentId);
      throw error;
    }
    this.update(project.id, () => ({ agentId, vendor, model }));
  }

  private async endAgent(project: ResearchProject): Promise<void> {
    if (!project.agentId) return;
    this.owners.delete(project.agentId);
    const live = this.host.liveAgent(project.agentId);
    if (live && live.status !== 'stopped') await this.host.stop(project.agentId);
  }

  /** Ends the conversation. Sources and notes stay. */
  async newChat(id: string): Promise<void> {
    const project = this.project(id);
    await this.endAgent(project);
    this.own(project).clearMessages();
    this.docs.discardPending(id);
    this.update(id, () => ({ agentId: undefined, vendor: undefined, model: undefined }));
  }

  /** Files replies from research agents into their project's conversation. */
  observe(event: AgentEvent): void {
    // Leave to use the web ends with the answer. A message sent from the session's own page does not get it.
    const answered = this.owners.get(event.agentId);
    if (answered && (event.kind === 'stop' || (event.kind === 'status' && /^turn complete/i.test(event.summary)))) this.webTurns.delete(answered);
    if ((event.kind !== 'assistant' && event.kind !== 'error') || !event.summary.trim()) return;
    const projectId = this.owners.get(event.agentId);
    const project = projectId ? this.host.store.loadRecord<ResearchProject>(TABLE, projectId) : undefined;
    if (project) this.own(project).appendMessage({ ts: event.ts, role: event.kind === 'error' ? 'error' : 'agent', text: event.summary });
  }
}
