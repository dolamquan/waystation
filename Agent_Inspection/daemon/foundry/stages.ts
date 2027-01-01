import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigError, parseRepoRules, remoteOf, repoConfig, type Config, type RepoConfig, type RepoRules, type VendorName } from './config.ts';
import { lessonFrom, lessonSection, type Lesson } from './lessons.ts';
import { buildLevel, modelFor, shouldUseOwnChoice, type Level } from './models.ts';
import { BranchMoved, Mirror, PatchError, PushRefused } from './git.ts';
import { restFor } from './quota.ts';
import type { Ticket, TicketEvent } from './pipeline.ts';
import { branchFor, type Publisher } from './publisher.ts';
import type { AgentResult, Sandbox } from './sandbox.ts';
import type { PlanLimit } from '../usage/windowTypes.ts';
import { BUILD_OUTPUT, type AgentOutcome, type BuildOutput, type OutputParser, type OutputSpec, type Vendor } from './vendors/types.ts';

const RULES_FILE = '.foundry.yml';
const MINUTE = 60_000;
const MAX_LINE = 8 * 1024 * 1024;
const MAX_LOG_BYTES = 50 * 1024 * 1024;
const BUILDER_ROLE = readFileSync(join(import.meta.dirname, 'roles', 'builder.md'), 'utf8');

export interface StageContext {
  readonly config: Config;
  readonly sandbox: Sandbox;
  readonly publisherFor: (repo: RepoConfig) => Publisher;
  readonly now: () => number;
  /** Called right after a push, before anything else can fail. */
  readonly recordPush: (ticketId: number, sha: string) => void;
  /** Keeps the work of an agent that was ended early because the owner stepped in. */
  readonly recordProgress: (from: Ticket, work: { readonly sha: string; readonly base: string; readonly main: string; readonly by: string }) => void;
  /** Called after every agent run with what the vendor said about its plan limits, if anything. */
  readonly recordUsage: (vendor: VendorName, limits: readonly PlanLimit[]) => void;
  /** Notes which model a run uses. Null means the agent's own choice. */
  readonly recordModel: (runId: number, model: string | null) => void;
  readonly lessonsFor: (repo: string) => readonly Lesson[];
}

export interface StageJob {
  readonly ticket: Ticket;
  readonly runId: number;
  readonly signal: AbortSignal;
  /** Set when the owner corrects or takes over a running build: its work so far is kept. */
  readonly wrapUp: AbortSignal;
  /** The finished ticket this one builds on. */
  readonly after: Ticket | null;
  /** Throws if the owner redirected the ticket. Called right before anything that is visible outside. */
  readonly checkpoint: () => void;
}

export type VendorProblem = Extract<AgentOutcome, { kind: 'limit' | 'auth' }>;
export type BuildResult =
  | { readonly kind: 'event'; readonly event: TicketEvent }
  | { readonly kind: 'interrupted' }
  | { readonly kind: 'vendor_unavailable'; readonly outcome: VendorProblem };

/** Where a build starts from. Repairs start from the ticket's earlier work, but always land on the same base. */
interface Origin { readonly mirror: Mirror; readonly base: string; readonly main: string; readonly start: string; readonly rules: RepoRules }

export const mirrorsDir = (config: Config): string => join(config.home, 'mirrors');

export const mirrorFor = (config: Config, repo: RepoConfig, signal?: AbortSignal): Mirror =>
  new Mirror(join(mirrorsDir(config), `${repo.name.replace('/', '__')}.git`), remoteOf(repo), signal);

export const logPath = (config: Pick<Config, 'home'>, runId: number): string => join(config.home, 'logs', `run-${runId}.log`);

export const asEvent = (event: TicketEvent): BuildResult => ({ kind: 'event', event });
export const failed = (message: string): BuildResult => asEvent({ kind: 'stage_failed', message });
const blocked = (message: string): TicketEvent => ({ kind: 'block', message });

/** Checks come from the owner's config or the main-branch commit the work started on, so a ticket cannot loosen its own. */
export async function rulesAt(mirror: Mirror, repo: RepoConfig, sha: string): Promise<RepoRules> {
  if (repo.rules) return repo.rules;
  const text = await mirror.readFile(sha, RULES_FILE);
  if (text === undefined) throw new ConfigError(`The repo has no ${RULES_FILE} on its main branch. Add one that lists its checks.`);
  return parseRepoRules(text);
}

export function builderPrompt(ticket: Ticket, rules: RepoRules, lessons: readonly Lesson[] = []): string {
  const section = (title: string, body: string): string => `## ${title}\n\n${body}\n`;
  const checks = [...(rules.setup ? [`setup: ${rules.setup}`] : []), ...rules.checks.map(check => `${check.name}: ${check.run}`)];
  const decisions = ticket.decisions.map(entry => `- ${entry.question}\n  Answer: ${entry.answer}`);
  return [
    BUILDER_ROLE,
    section(`Ticket ${ticket.id}: ${ticket.title}`, ticket.body),
    section('Acceptance criteria', ticket.acceptance.map(item => `- ${item}`).join('\n')),
    section('Checks that will run on your work', checks.map(line => `- ${line}`).join('\n')),
    ...lessonSection(lessons),
    ...(decisions.length ? [section('Decisions already made by the owner', decisions.join('\n'))] : []),
    ...(ticket.candidate ? [section('Earlier work', 'The folder already contains your work from an earlier attempt. Continue from it.')] : []),
    ...(ticket.feedback ? [section('What went wrong with the last attempt', `Fix the cause. If the reviewer is mistaken, leave that part as it is and say why in your summary.\n\n\`\`\`\n${ticket.feedback}\n\`\`\``)] : []),
  ].join('\n');
}

/** Feeds complete lines to the parser and keeps a log. Both are capped, because the agent controls what arrives. */
function lineSink(parser: Pick<OutputParser, 'line'>, path: string): { write(chunk: Buffer): void; end(): void } {
  const decoder = new TextDecoder();
  let parts: string[] = [];
  let length = 0;
  let logged = 0;
  const add = (text: string): void => {
    length += text.length;
    if (length > MAX_LINE) parts = [];
    else parts.push(text);
  };
  const flush = (): void => {
    const line = parts.join('');
    parts = [];
    length = 0;
    if (line) parser.line(line);
  };
  return {
    write(chunk) {
      if (logged < MAX_LOG_BYTES) appendFileSync(path, chunk);
      logged += chunk.length;
      decoder.decode(chunk, { stream: true }).split('\n').forEach((piece, index) => {
        if (index) flush();
        add(piece);
      });
    },
    end: flush,
  };
}

export interface AgentTask<T> { readonly mirror: Mirror; readonly start: string; readonly prompt: string; readonly minutes: number; readonly spec: OutputSpec<T>; readonly level: Level }
interface Attempt<T> { readonly result: AgentResult; readonly outcome: AgentOutcome<T>; /** Its plan is too full to go on. */ readonly mustRest: boolean }

async function runOnce<T>(ctx: StageContext, job: StageJob, vendor: Vendor, task: AgentTask<T>, model: string | undefined): Promise<Attempt<T>> {
  const { config, sandbox, now } = ctx;
  const { mirror, start, prompt, minutes, spec } = task;
  const parser = vendor.parser(spec);
  ctx.recordModel(job.runId, model ?? null);
  mkdirSync(join(config.home, 'logs'), { recursive: true });
  const sink = lineSink(parser, logPath(config, job.runId));
  const result = await sandbox.runAgent({
    runId: `run${job.runId}`, bundle: await mirror.bundle(start), start, command: vendor.command(model, spec.jsonSchema),
    prompt, timeoutMs: minutes * MINUTE, signal: job.signal, wrapUp: job.wrapUp,
    onStdout: chunk => sink.write(chunk),
  }, files => vendor.absorb(files));
  sink.end();
  ctx.recordUsage(vendor.name, parser.limits());
  const outcome: AgentOutcome<T> = result.timedOut
    ? { kind: 'error', message: `it did not finish within ${minutes} minutes.` }
    : parser.finish(result, now());
  return { result, outcome, mustRest: restFor(parser.limits(), config.limits, now()) !== null };
}

/** One agent run in a container. If the plan does not include the model picked for it, the agent's own choice does the work. */
export async function runVendor<T>(ctx: StageContext, job: StageJob, vendor: Vendor, task: AgentTask<T>): Promise<Attempt<T>> {
  const model = modelFor(ctx.config, vendor.name, task.level);
  const first = await runOnce(ctx, job, vendor, task, model);
  if (job.wrapUp.aborted || job.signal.aborted || first.mustRest || !shouldUseOwnChoice(model, first.outcome)) return first;
  return runOnce(ctx, job, vendor, task, undefined);
}

const commitMessage = (ticket: Ticket): string => `${ticket.title}\n\nFoundry-Ticket: ${ticket.id}`;

/** Saves what an agent had when the owner stepped in. If that cannot be used, the ticket keeps its earlier work. */
async function saveProgress(ctx: StageContext, ticket: Ticket, { mirror, base, main, start }: Origin, by: VendorName, patch: Buffer): Promise<void> {
  if (!patch.length) return;
  try {
    ctx.recordProgress(ticket, { sha: await mirror.commitPatch({ base, start, patch, message: commitMessage(ticket), ticketId: ticket.id }), base, main, by });
  } catch (error) {
    if (!(error instanceof PatchError)) throw error;
  }
}

async function saveWork(ticket: Ticket, origin: Origin, by: VendorName, output: BuildOutput, patch: Buffer): Promise<BuildResult> {
  const { mirror, base, main, start } = origin;
  const message = commitMessage(ticket);
  let sha: string;
  try {
    sha = await mirror.commitPatch({ base, start, patch, message, ticketId: ticket.id });
  } catch (error) {
    if (error instanceof PatchError) return failed(error.message);
    throw error;
  }
  if (output.status === 'needs_decision' && output.question) return asEvent({ kind: 'needs_decision', question: output.question, sha, base, main, by });
  if (await mirror.sameTree(sha, base)) return failed('The builder finished without changing anything.');
  return asEvent({ kind: 'built', sha, base, main, summary: output.summary, by, lesson: lessonFrom(ticket, output.lesson) });
}

export async function build(ctx: StageContext, job: StageJob, vendor: Vendor): Promise<BuildResult> {
  const { config } = ctx;
  const { ticket } = job;
  const repo = repoConfig(config, ticket.repo);
  const mirror = mirrorFor(config, repo, job.signal);
  const head = await mirror.fetch(repo.base, await ctx.publisherFor(repo).gitAuth(repo));
  const base = ticket.base ?? job.after?.candidate ?? head;
  const main = ticket.main ?? ticket.base ?? head;
  let origin: Origin;
  try {
    origin = { mirror, base, main, start: ticket.candidate ?? base, rules: await rulesAt(mirror, repo, main) };
  } catch (error) {
    if (error instanceof ConfigError) return asEvent(blocked(error.message));
    throw error;
  }

  const { result, outcome } = await runVendor(ctx, job, vendor, {
    mirror, start: origin.start, prompt: builderPrompt(ticket, origin.rules, ctx.lessonsFor(ticket.repo)), minutes: config.limits.buildMinutes, spec: BUILD_OUTPUT, level: buildLevel(ticket),
  });
  if (job.wrapUp.aborted) {
    await saveProgress(ctx, ticket, origin, vendor.name, result.patch);
    return { kind: 'interrupted' };
  }
  if (outcome.kind === 'limit' || outcome.kind === 'auth') return { kind: 'vendor_unavailable', outcome };
  if (outcome.kind === 'error') return failed(`${vendor.name}: ${outcome.message}`);
  return saveWork(ticket, origin, vendor.name, outcome.output, result.patch);
}

export async function check(ctx: StageContext, job: StageJob): Promise<TicketEvent> {
  const { config, sandbox } = ctx;
  const { ticket } = job;
  if (!ticket.candidate || !ticket.base) return blocked('There is no work to check.');
  const repo = repoConfig(config, ticket.repo);
  const mirror = mirrorFor(config, repo, job.signal);
  const results = await sandbox.runChecks({
    runId: `run${job.runId}`, bundle: await mirror.bundle(ticket.candidate), rules: await rulesAt(mirror, repo, ticket.main ?? ticket.base),
    timeoutMs: config.limits.checkMinutes * MINUTE, signal: job.signal,
  });
  mkdirSync(join(config.home, 'logs'), { recursive: true });
  appendFileSync(logPath(config, job.runId), results.map(entry => `=== ${entry.name}: ${entry.ok ? 'passed' : 'failed'}\n${entry.output}\n`).join('\n'));
  const failures = results.filter(entry => !entry.ok);
  if (!failures.length) return { kind: 'checks_passed' };
  return { kind: 'checks_failed', output: failures.map(entry => `${entry.name} failed:\n${entry.output}`).join('\n\n') };
}

export async function publish(ctx: StageContext, job: StageJob): Promise<TicketEvent> {
  const { config } = ctx;
  const { ticket } = job;
  if (!ticket.candidate) return blocked('There is no work to publish.');
  const repo = repoConfig(config, ticket.repo);
  const publisher = ctx.publisherFor(repo);
  const branch = branchFor(ticket);
  const auth = await publisher.gitAuth(repo);
  job.checkpoint();
  try {
    await mirrorFor(config, repo, job.signal).push({ sha: ticket.candidate, branch, lastPushed: ticket.pushedSha, auth });
  } catch (error) {
    if (error instanceof BranchMoved || error instanceof PushRefused) return blocked(error.message);
    throw error;
  }
  ctx.recordPush(ticket.id, ticket.candidate);
  job.checkpoint();
  return { kind: 'published', url: await publisher.announce(repo, ticket, branch) };
}

/** Puts the work so far on the ticket's branch, for the owner to carry on. */
export async function handover(ctx: StageContext, job: StageJob): Promise<TicketEvent> {
  const { config } = ctx;
  const { ticket } = job;
  const repo = repoConfig(config, ticket.repo);
  const mirror = mirrorFor(config, repo, job.signal);
  const auth = await ctx.publisherFor(repo).gitAuth(repo);
  const head = await mirror.fetch(repo.base, auth);
  const base = ticket.base ?? job.after?.candidate ?? head;
  const sha = ticket.candidate ?? base;
  const handedOver = { kind: 'handed_over', base, main: ticket.main ?? ticket.base ?? head } as const;
  job.checkpoint();
  try {
    await mirror.push({ sha, branch: branchFor(ticket), lastPushed: ticket.pushedSha, auth });
  } catch (error) {
    // The owner has already been working there. Their commits are what counts.
    if (error instanceof BranchMoved) return { ...handedOver, note: 'This branch already has commits of yours, so Foundry left it as it is.' };
    if (error instanceof PushRefused) return blocked(error.message);
    throw error;
  }
  ctx.recordPush(ticket.id, sha);
  return handedOver;
}

/** Takes over whatever the owner left on the ticket's branch. It goes through the same checks and review as an agent's work. */
export async function collect(ctx: StageContext, job: StageJob): Promise<TicketEvent> {
  const { config } = ctx;
  const { ticket } = job;
  if (!ticket.base) return blocked('There is nothing to hand back.');
  const repo = repoConfig(config, ticket.repo);
  const mirror = mirrorFor(config, repo, job.signal);
  const auth = await ctx.publisherFor(repo).gitAuth(repo);
  const branch = branchFor(ticket);
  if (!await mirror.remoteTip(branch, auth)) return { kind: 'nothing_new', message: `There is no branch ${branch} in the repo. Push it, then hand it back again.` };
  const head = await mirror.fetch(repo.base, auth);
  const tip = await mirror.fetch(branch, auth);
  const shared = await mirror.mergeBase(tip, head);
  // If the owner brought in a newer main, only their own changes should count as this ticket's work.
  const kept = await mirror.isAncestor(ticket.base, tip) && !await mirror.isAncestor(ticket.base, shared);
  const base = kept ? ticket.base : shared;
  if (await mirror.sameTree(tip, base)) return { kind: 'nothing_new', message: `${branch} has no changes yet. Commit and push them, then hand it back again.` };
  job.checkpoint();
  ctx.recordPush(ticket.id, tip);
  return { kind: 'collected', sha: tip, base };
}
