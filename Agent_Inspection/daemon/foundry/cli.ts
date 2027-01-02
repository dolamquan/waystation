#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { BACKGROUND_ENV, actOnTicket, clearControlFiles, outputPath, paused, setPaused } from './control.ts';
import { ConfigError, VENDOR_NAMES, foundryHome, loadConfig, repoConfig, secretsDir, type VendorName } from './config.ts';
import { Dispatcher, UNTIL_ENABLED, type Log } from './dispatcher.ts';
import { HelperHub } from './helpers/hub.ts';
import { PooledSandbox } from './helpers/pool.ts';
import { PhoneBot } from './phone/bot.ts';
import { InvalidTransition, approvalHash, type Ticket } from './pipeline.ts';
import { liveConfig, livePublishers } from './live.ts';
import { AGENT_IMAGE, DockerSandbox, PROXY_IMAGE } from './sandbox.ts';
import { logPath } from './stages.ts';
import { AlreadyRunning, NotFound, Store, acquireDispatcherLock } from './store.ts';
import { stopAsked, supervise } from './supervise.ts';
import { TicketFileError, parseTicketFile } from './ticketFile.ts';
import { ClaudeVendor, claudeTokenPath } from './vendors/claude.ts';
import { CodexVendor, codexHomeDir } from './vendors/codex.ts';
import { Upkeep, backUp } from './upkeep.ts';
import type { Vendor } from './vendors/types.ts';

const HELP = `foundry: turns approved tickets into checked pull requests

  init                     create the data folder and a starter config.yml
  images                   build the agent and proxy images
  login codex|claude       sign an agent in with your own subscription
  add <file.yml>           add a ticket (repo, title, body, acceptance)
  list                     all tickets, and any agent that is unavailable
  show <id>                one ticket with its runs
  approve <id> [--yes]     read a ticket and queue it
  answer <id> <text>       answer a question an agent asked
  stop <id>                stop a ticket and keep its work
  retry <id> [--fresh]     run a blocked or stopped ticket again; --fresh starts over from the newest main
  steer <id> <text>        correct a ticket, also while it runs or after it finished
  takeover <id>            put the work so far on its branch and leave the rest to you
  handback <id>            give it back; your work goes through the same checks and review
  merge <id>               merge finished work once its checks pass with the newest main
  revert <id>              undo a merge Foundry made
  backup                   copy tickets and settings now
  enable codex|claude      use an agent again after fixing its login
  logs <run>               print a run's log
  run                      start the dispatcher
  pause | resume           start nothing new, or carry on

Data lives in ${foundryHome()} (set FOUNDRY_HOME to change it).
`;

const STARTER_CONFIG = `# Repos Foundry may work on. Each needs a .foundry.yml on its main branch.
repos:
#  - name: you/pilot                 # opens pull requests through the GitHub App
#  - name: local/pilot               # only pushes a branch, no GitHub needed
#    remote: C:/code/pilot.git
#    publish: branch
# github:
#   appId: 123456                    # key goes in secrets/github-app.pem
builders: [codex, claude]            # tried in this order
`;

class UsageError extends Error {}

const home = foundryHome();
/** Agents write some of what is shown here, so control codes that could rewrite the terminal are removed. */
const printable = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
const say = (text: string): void => { process.stdout.write(`${printable(text)}\n`); };
const openStore = (): Store => {
  loadConfig(home);
  return new Store(join(home, 'foundry.db'));
};

function ticketId(value: string | undefined): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new UsageError('Give a ticket number.');
  return id;
}

function vendorName(value: string | undefined): VendorName {
  const name = VENDOR_NAMES.find(entry => entry === value);
  if (!name) throw new UsageError(`Choose one of: ${VENDOR_NAMES.join(', ')}.`);
  return name;
}

function describe(ticket: Ticket): string {
  return [
    `#${ticket.id} ${ticket.title}  [${ticket.status}]`, `repo: ${ticket.repo}`, '', ticket.body.trim(), '',
    'Acceptance criteria:', ...ticket.acceptance.map(item => `  - ${item}`),
    ...(ticket.question ? ['', `Question: ${ticket.question.text}`, ...ticket.question.options.map(item => `  - ${item}`), `Recommended: ${ticket.question.recommendation}`] : []),
    ...(ticket.reason ? ['', `Last problem: ${ticket.reason}`] : []),
    ...(ticket.prUrl ? ['', `Result: ${ticket.prUrl}`] : []),
  ].join('\n');
}

function init(): void {
  mkdirSync(secretsDir(home), { recursive: true, mode: 0o700 });
  const path = join(home, 'config.yml');
  if (existsSync(path)) { say(`${path} already exists.`); return; }
  writeFileSync(path, STARTER_CONFIG);
  say(`Created ${path}. Add a repo there, then run "foundry images" and "foundry login codex".`);
}

function images(): void {
  const root = join(import.meta.dirname, 'docker');
  const builds = [['-t', PROXY_IMAGE, '-f', join(root, 'proxy', 'Dockerfile'), root], ['-t', AGENT_IMAGE, '-f', join(root, 'agent.Dockerfile'), root]];
  for (const args of builds) {
    const { status, error } = spawnSync('docker', ['build', ...args], { stdio: 'inherit' });
    if (error || status !== 0) throw new Error('An image failed to build. Is Docker running?');
  }
}

async function readHidden(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const reader = createInterface({ input: process.stdin, output: silent, terminal: Boolean(process.stdin.isTTY) });
  try {
    return (await reader.question('')).trim();
  } finally {
    reader.close();
    process.stdout.write('\n');
  }
}

async function login(vendor: VendorName): Promise<void> {
  if (vendor === 'codex') {
    // A separate login: sharing one with your own Codex would make them log each other out.
    mkdirSync(codexHomeDir(home), { recursive: true, mode: 0o700 });
    const env = { ...process.env, CODEX_HOME: codexHomeDir(home) };
    spawnSync('codex -c cli_auth_credentials_store=file login', { stdio: 'inherit', shell: true, env });
    if (!new CodexVendor(home).configured()) throw new Error('Codex is not signed in with a ChatGPT plan yet.');
  } else {
    say('In another terminal run "claude setup-token", then paste the token here. It will not be shown.');
    const token = await readHidden('Token: ');
    if (!/^sk-ant-oat\S+$/.test(token)) throw new UsageError('That does not look like a setup token (they start with sk-ant-oat).');
    mkdirSync(secretsDir(home), { recursive: true, mode: 0o700 });
    writeFileSync(claudeTokenPath(home), token, { mode: 0o600 });
  }
  if (existsSync(join(home, 'config.yml'))) openStore().unblockVendor(vendor);
  say(`${vendor} is signed in.`);
}

function add(path: string | undefined): void {
  if (!path) throw new UsageError('Give the path of a ticket file.');
  const input = parseTicketFile(readFileSync(path, 'utf8'), path);
  repoConfig(loadConfig(home), input.repo);
  const ticket = openStore().addTicket(input, Date.now());
  say(`Added ticket ${ticket.id}. Review and queue it with "foundry approve ${ticket.id}".`);
}

function list(): void {
  const store = openStore();
  const tickets = store.tickets();
  if (!tickets.length) say('No tickets yet.');
  tickets.forEach(ticket => say(`#${String(ticket.id).padEnd(4)} ${ticket.status.padEnd(13)} ${ticket.repo.padEnd(24)} ${ticket.title}`));
  for (const block of store.vendorBlocks(Date.now())) {
    const until = block.until === UNTIL_ENABLED ? `until you run "foundry enable ${block.vendor}"` : `until ${new Date(block.until).toLocaleString()}`;
    say(`${block.vendor} is unavailable ${until}: ${block.reason}`);
  }
}

function show(id: number): void {
  const store = openStore();
  say(describe(store.ticket(id)));
  say('\nRuns:');
  store.runs(id).forEach(run => say(`  ${run.id}: ${run.stage}${run.vendor ? ` (${run.vendor})` : ''} ${run.status}  ${run.detail.split('\n')[0]}`));
}

function decideMerge(id: number, kind: 'merge' | 'revert'): void {
  const store = openStore();
  const record = store.merge(id);
  if (!record) throw new UsageError(`#${id} has no finished work yet.`);
  record.reasons.forEach(reason => say(`Look at: ${reason}`));
  actOnTicket(home, id, { action: kind, sha: record.sha }, Date.now());
  say(kind === 'merge' ? 'It will be merged once its checks pass with the newest main.' : 'The merge will be undone.');
}

function logs(runId: number): void {
  const path = logPath(loadConfig(home), runId);
  if (!existsSync(path)) throw new UsageError(`Run ${runId} has no log.`);
  say(readFileSync(path, 'utf8'));
}

async function approve(id: number, yes: boolean): Promise<void> {
  const store = openStore();
  const ticket = store.ticket(id);
  say(describe(ticket));
  if (!yes) {
    const reader = createInterface({ input: process.stdin, output: process.stdout });
    const reply = await reader.question('\nQueue this ticket? (y/N) ');
    reader.close();
    if (!/^y(es)?$/i.test(reply.trim())) { say('Not queued.'); return; }
  }
  // The hash of what was printed above, so text changed in the meantime is refused.
  store.applyEvent(id, { kind: 'approve', hash: approvalHash(ticket) }, Date.now());
  say(`Ticket ${id} is queued.`);
}

/** Foundry works without its bot, so a bot that cannot start is only reported. */
function startPhone(store: Store, log: Log): PhoneBot | null {
  try {
    const phone = new PhoneBot({ home, store, log, now: Date.now });
    phone.start();
    return phone;
  } catch (error) {
    log('the phone bot could not start', { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

async function runDispatcher(): Promise<void> {
  const log = (message: string, fields: Record<string, unknown> = {}): void => {
    const line = JSON.stringify({ at: new Date().toISOString(), message, ...fields });
    // Waystation reads this file however Foundry was started.
    appendFileSync(outputPath(home), `${line}\n`);
    if (!process.env[BACKGROUND_ENV]) say(line);
  };
  const live = liveConfig(home, error => log('config.yml has a mistake, so the last good version is still in use', { error }));
  const config = live();
  const release = acquireDispatcherLock(home);
  clearControlFiles(home);
  const store = openStore();
  const vendors = new Map<VendorName, Vendor>([['codex', new CodexVendor(home)], ['claude', new ClaudeVendor(home)]]);
  const hub = new HelperHub({ home, log, now: Date.now });
  // Foundry works alone just as well.
  await hub.start().catch((error: unknown) => log('other computers cannot help now', { error: error instanceof Error ? error.message : String(error) }));
  const sandbox = new PooledSandbox(new DockerSandbox({ home, memory: config.limits.memory, cpus: config.limits.cpus }), hub, log);
  const dispatcher = new Dispatcher({ store, vendors, log, paused: () => paused(home), stages: { get config() { return live(); }, sandbox, publisherFor: livePublishers(live), now: Date.now } });

  const signedIn = config.builders.filter(name => vendors.get(name)?.configured());
  if (!signedIn.length) log('no agent is signed in; run "foundry login codex" or "foundry login claude"');
  if (paused(home)) log('paused, so nothing new starts; run "foundry resume" to carry on');
  const phone = startPhone(store, log);
  const upkeep = new Upkeep({ config: live, store, log, now: Date.now, lastTickAt: () => dispatcher.lastTickAt });
  upkeep.start();
  const finished = await supervise(dispatcher, stopAsked(home), state => log(state, { home, builders: signedIn }));
  upkeep.stop();
  await hub.stop();
  await phone?.stop();
  // Recovery may still be waiting for Docker, and nothing else would end it.
  if (!finished) process.exit(0);
  store.close();
  release();
}

async function main(argv: readonly string[]): Promise<void> {
  const { positionals, values } = parseArgs({ args: [...argv], allowPositionals: true, options: { yes: { type: 'boolean', default: false }, fresh: { type: 'boolean', default: false } } });
  const [command, first, ...rest] = positionals;
  const operate = (event: Parameters<Store['applyEvent']>[1]): void => {
    const id = ticketId(first);
    say(`Ticket ${id} is now: ${openStore().applyEvent(id, event, Date.now()).status}`);
  };
  switch (command) {
    case 'init': return init();
    case 'images': return images();
    case 'login': return login(vendorName(first));
    case 'add': return add(first);
    case 'list': return list();
    case 'show': return show(ticketId(first));
    case 'approve': return approve(ticketId(first), values.yes);
    case 'answer':
      if (!rest.length) throw new UsageError('Give your answer after the ticket number.');
      return operate({ kind: 'answer', text: rest.join(' ') });
    case 'stop': return operate({ kind: 'stop' });
    case 'retry': return operate({ kind: 'retry', fresh: values.fresh });
    case 'steer':
      if (!rest.length) throw new UsageError('Say what should change after the ticket number.');
      return operate({ kind: 'steer', text: rest.join(' ') });
    case 'takeover': return operate({ kind: 'take_over' });
    case 'handback': return operate({ kind: 'hand_back' });
    case 'merge': case 'revert': return decideMerge(ticketId(first), command);
    case 'backup': return say(`Saved ${backUp(loadConfig(home), openStore(), Date.now())}`);
    case 'enable': openStore().unblockVendor(vendorName(first)); return say(`${first} is enabled.`);
    case 'logs': return logs(ticketId(first));
    case 'pause': case 'resume': setPaused(home, command === 'pause'); return say(command === 'pause' ? 'Paused. Nothing new starts.' : 'Carrying on.');
    case 'run': return runDispatcher();
    case undefined: case 'help': return say(HELP);
    default: throw new UsageError(`Unknown command "${command}". Run "foundry help".`);
  }
}

const EXPECTED = [UsageError, ConfigError, TicketFileError, InvalidTransition, NotFound, AlreadyRunning];

main(process.argv.slice(2)).catch((error: unknown) => {
  const known = EXPECTED.some(kind => error instanceof kind);
  process.stderr.write(`${known ? (error as Error).message : error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
