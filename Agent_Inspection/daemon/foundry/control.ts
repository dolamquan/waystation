import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { readTail } from './activity.ts';
import { ConfigError, VENDOR_NAMES, loadConfig, remoteOf, repoConfig, type VendorName } from './config.ts';
import { InvalidTransition, type TicketEvent, type TicketStatus } from './pipeline.ts';
import { MAX_LESSON, type Lesson } from './lessons.ts';
import { NotFound, Store, dispatcherRunning } from './store.ts';
import { TicketFileError, parseTicket } from './ticketFile.ts';
import { ClaudeVendor } from './vendors/claude.ts';
import { CodexVendor } from './vendors/codex.ts';
import { parseLine } from './vendors/types.ts';

/** What Waystation can do to Foundry. The dispatcher is a separate process, so these work through its data folder. */

const actionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('approve'), hash: z.string().min(1) }),
  // `epoch` says which question was on screen, so an answer cannot land on a later one.
  z.strictObject({ action: z.literal('answer'), epoch: z.number().int(), text: z.string().trim().min(1, 'Write an answer first.').max(4_000) }),
  z.strictObject({ action: z.literal('answers'), epoch: z.number().int(), texts: z.array(z.string().trim().min(1, 'Answer every question first.').max(4_000)).min(1) }),
  z.strictObject({ action: z.literal('accept'), hash: z.string().min(1) }),
  z.strictObject({ action: z.literal('revise'), epoch: z.number().int(), text: z.string().trim().min(1, 'Say what should change.').max(4_000) }),
  z.strictObject({ action: z.literal('overrule'), sha: z.string().min(1) }),
  z.strictObject({ action: z.literal('steer'), text: z.string().trim().min(1, 'Say what should change.').max(4_000) }),
  z.strictObject({ action: z.literal('take_over') }),
  z.strictObject({ action: z.literal('hand_back') }),
  // `sha` is the work that was on screen.
  z.strictObject({ action: z.enum(['merge', 'decline', 'revert']), sha: z.string().min(1) }),
  z.strictObject({ action: z.literal('stop') }),
  z.strictObject({ action: z.enum(['archive', 'unarchive']) }),
  z.strictObject({ action: z.literal('retry'), fresh: z.boolean().default(false) }),
]);
const ideaSchema = z.strictObject({ repo: z.string().min(1), text: z.string().trim().min(10, 'Say a little more about the idea.').max(20_000) });
export type FoundryAction = z.input<typeof actionSchema>;

export interface ControlState {
  readonly running: boolean;
  readonly starting: boolean;
  readonly stopping: boolean;
  /** Switched on: Waystation starts it again if it stops by itself. */
  readonly wanted: boolean;
  /** Still running and reachable, but starting nothing new. */
  readonly paused: boolean;
  /** Repos work can be added for. `where` is the folder or GitHub address finished branches go to. */
  readonly repos: readonly { readonly name: string; readonly where: string; readonly base: string; readonly opensPullRequests: boolean }[];
  readonly agents: readonly { readonly name: VendorName; readonly signedIn: boolean }[];
  /** Why Foundry is not getting on with its work, if it said so. */
  readonly problem: string | null;
  /** Where to run the sign-in command. */
  readonly folder: string;
}

export class ControlError extends Error {}

const REFUSALS = [ConfigError, ControlError, InvalidTransition, NotFound, TicketFileError];
/** True for Foundry's own refusals: answers for the owner, not faults. */
export const isRefusal = (error: unknown): boolean => REFUSALS.some(kind => error instanceof kind);

const APP_FOLDER = join(import.meta.dirname, '..', '..');
const stopPath = (home: string): string => join(home, 'stop-requested');
export const outputPath = (home: string): string => join(home, 'dispatcher.log');
export const stopRequested = (home: string): boolean => existsSync(stopPath(home));
const wantedPath = (home: string): string => join(home, 'keep-running');
export const wanted = (home: string): boolean => existsSync(wantedPath(home));
const pausedPath = (home: string): string => join(home, 'paused');
export const paused = (home: string): boolean => existsSync(pausedPath(home));
const startingPath = (home: string): string => join(home, 'starting');
/** Set for a dispatcher started from Waystation, which has no terminal to print to. */
export const BACKGROUND_ENV = 'FOUNDRY_BACKGROUND';
const START_LIMIT_MS = 60_000;

/** Called by a dispatcher once it holds the lock. */
export function clearControlFiles(home: string): void {
  [stopPath(home), startingPath(home), outputPath(home)].forEach(path => rmSync(path, { force: true }));
}

/** True from the click until the new process holds the lock or exits. */
export function isStarting(home: string, now = Date.now()): boolean {
  try {
    const { pid, at } = JSON.parse(readFileSync(startingPath(home), 'utf8')) as { pid: number; at: number };
    if (now - at > START_LIMIT_MS) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The dispatcher logs JSON lines, so plain text after the last one is the error it gave up with. */
function lastProblem(home: string, running: boolean): string | null {
  const lines = readTail(outputPath(home)).split('\n').filter(line => line.trim());
  const lastEvent = lines.findLastIndex(line => parseLine(line));
  if (!running) return lines[lastEvent + 1] ?? null;
  const message = String(parseLine(lines[lastEvent] ?? '')?.message ?? '');
  return message.startsWith('waiting for') ? message : null;
}

function agents(home: string, builders: readonly VendorName[]): ControlState['agents'] {
  const vendors = { codex: new CodexVendor(home), claude: new ClaudeVendor(home) };
  return [...new Set(builders)].map(name => ({ name, signedIn: vendors[name].configured() }));
}

export function controlState(home: string, running: boolean): ControlState {
  const state = { running, wanted: wanted(home), paused: paused(home), starting: !running && isStarting(home), stopping: running && stopRequested(home), folder: APP_FOLDER };
  if (!existsSync(join(home, 'config.yml'))) return { ...state, repos: [], agents: [], problem: null };
  try {
    const { repos, builders, refiners, reviewers } = loadConfig(home);
    const listed = repos.map(repo => ({ name: repo.name, where: remoteOf(repo), base: repo.base, opensPullRequests: repo.publish === 'github' }));
    return { ...state, repos: listed, agents: agents(home, [...builders, ...refiners, ...reviewers]), problem: lastProblem(home, running) };
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return { ...state, repos: [], agents: [], problem: error.message };
  }
}

function withStore<T>(home: string, work: (store: Store) => T): T {
  loadConfig(home);
  const store = new Store(join(home, 'foundry.db'));
  try {
    return work(store);
  } finally {
    store.close();
  }
}

export function addTicket(home: string, raw: unknown, now: number): number {
  const input = parseTicket(raw, 'The ticket');
  repoConfig(loadConfig(home), input.repo);
  return withStore(home, store => store.addTicket(input, now).id);
}

export function addIdea(home: string, raw: unknown, now: number): number {
  const parsed = ideaSchema.safeParse(raw);
  if (!parsed.success) throw new ControlError(parsed.error.issues[0]?.message ?? 'Describe the idea.');
  repoConfig(loadConfig(home), parsed.data.repo);
  return withStore(home, store => store.addIdea(parsed.data, now).id);
}

/** What the owner sent was about something that has since moved on. */
function onlyIfCurrent(home: string, id: number, status: TicketStatus, epoch: number, event: TicketEvent, now: number): void {
  const applied = withStore(home, store => store.applyResult({ id, status, epoch }, event, now));
  if (!applied) throw new ControlError('This has already been answered or changed. Look at it again.');
}

export function actOnTicket(home: string, id: number, raw: unknown, now: number): void {
  const parsed = actionSchema.safeParse(raw);
  if (!parsed.success) throw new ControlError(parsed.error.issues[0]?.message ?? 'Unknown action.');
  const { data } = parsed;
  if (data.action === 'answer') return onlyIfCurrent(home, id, 'needs_answer', data.epoch, { kind: 'answer', text: data.text }, now);
  if (data.action === 'answers') return onlyIfCurrent(home, id, 'needs_answer', data.epoch, { kind: 'answers', texts: data.texts }, now);
  if (data.action === 'revise') return onlyIfCurrent(home, id, 'proposed', data.epoch, { kind: 'revise', text: data.text }, now);
  if (data.action === 'accept') { withStore(home, store => store.acceptPlan(id, data.hash, now)); return; }
  if (data.action === 'merge' || data.action === 'decline' || data.action === 'revert') {
    return withStore(home, store => {
      if (data.action === 'merge' && !repoConfig(loadConfig(home), store.ticket(id).repo).merge) throw new ControlError('Merging is switched off for this repo in config.yml.');
      store.decideMerge(id, { kind: data.action, sha: data.sha }, now);
    });
  }
  if (data.action === 'archive') return withStore(home, store => store.archive(id, now));
  if (data.action === 'unarchive') return withStore(home, store => store.unarchive(id));
  const { action, ...rest } = data;
  withStore(home, store => store.applyEvent(id, { kind: action, ...rest } as TicketEvent, now));
}

/** Clears the dashboard of everything that is finished. */
export const archiveFinished = (home: string, now: number): number => withStore(home, store => store.archiveFinished(now));

const lessonSchema = z.strictObject({ repo: z.string().min(1), text: z.string().trim().min(3, 'Write what agents should remember.').max(MAX_LESSON, `Keep it under ${MAX_LESSON} characters.`) });

/** What agents have learned, newest first. Empty before the first ticket. */
export const lessons = (home: string): Lesson[] => (existsSync(join(home, 'foundry.db')) ? withStore(home, store => store.lessons()).reverse() : []);

export function addLesson(home: string, raw: unknown, now: number): void {
  const parsed = lessonSchema.safeParse(raw);
  if (!parsed.success) throw new ControlError(parsed.error.issues[0]?.message ?? 'Write what agents should remember.');
  const { repo, text } = parsed.data;
  repoConfig(loadConfig(home), repo);
  if (!withStore(home, store => store.addLesson(repo, text, now))) throw new ControlError('Agents already know this one.');
}

export const forgetLesson = (home: string, id: number): void => withStore(home, store => store.forget(id));

const repoActionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('carry_on'), repo: z.string().min(1), ticketId: z.number().int() }),
  z.strictObject({ action: z.enum(['auto_on', 'auto_off']), repo: z.string().min(1) }),
]);
export type FoundryRepoAction = z.input<typeof repoActionSchema>;

/** What the owner decides for a whole repo: go on after main broke, or let Foundry merge by itself. */
export function actOnRepo(home: string, raw: unknown): string {
  const parsed = repoActionSchema.safeParse(raw);
  if (!parsed.success) throw new ControlError('Unknown action.');
  const { repo, action } = parsed.data;
  repoConfig(loadConfig(home), repo);
  withStore(home, store => store.changeRepo(repo, action, 'ticketId' in parsed.data ? parsed.data.ticketId : undefined));
  return repo;
}

/** Lets a resting agent carry on. It rests again after its next run if its plan is still too full. */
export function wakeAgent(home: string, name: string | undefined): void {
  const vendor = VENDOR_NAMES.find(entry => entry === name);
  if (!vendor) throw new ControlError('There is no such agent.');
  withStore(home, store => store.unblockVendor(vendor));
}

/** Switches Foundry on, and keeps it on until `switchOff`. */
export function switchOn(home: string): void {
  startDispatcher(home);
  writeFileSync(wantedPath(home), '');
  setPaused(home, false);
}

/** Paused work finishes the step it is on. The pause outlasts a crash or a reboot. */
export function setPaused(home: string, value: boolean): void {
  if (value) writeFileSync(pausedPath(home), '');
  else rmSync(pausedPath(home), { force: true });
}

/** Starts the dispatcher in the background. It keeps running when Waystation closes. */
export function startDispatcher(home: string): void {
  if (dispatcherRunning(home)) throw new ControlError(stopRequested(home) ? 'Foundry is still stopping. Try again in a moment.' : 'Foundry is already running.');
  if (isStarting(home)) throw new ControlError('Foundry is already starting.');
  const { builders, refiners } = loadConfig(home);
  if (!agents(home, [...builders, ...refiners]).some(agent => agent.signedIn)) throw new ControlError('Sign in an agent first.');
  const output = openSync(outputPath(home), 'a');
  try {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, 'cli.ts'), 'run'], {
      cwd: home, detached: true, windowsHide: true, stdio: ['ignore', output, output], env: { ...process.env, FOUNDRY_HOME: home, [BACKGROUND_ENV]: '1' },
    });
    child.on('error', error => { writeFileSync(outputPath(home), `Could not start Foundry: ${error.message}\n`); });
    if (child.pid) writeFileSync(startingPath(home), JSON.stringify({ pid: child.pid, at: Date.now() }));
    child.unref();
  } finally {
    closeSync(output);
  }
}

/** Running agents are cancelled without counting against their tickets. */
export function switchOff(home: string): void {
  if (!dispatcherRunning(home) && isStarting(home)) throw new ControlError('Foundry is still starting. Try again in a moment.');
  const wasWanted = wanted(home);
  rmSync(wantedPath(home), { force: true });
  if (!dispatcherRunning(home) && wasWanted) return;
  if (!dispatcherRunning(home)) throw new ControlError('Foundry is not running.');
  writeFileSync(stopPath(home), '');
}
