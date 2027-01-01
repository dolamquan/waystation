import { foundryBoard, foundryChanges } from '../board.ts';
import type { RepoAction } from '../merge.ts';
import { VENDOR_NAMES, loadConfig } from '../config.ts';
import { ControlError, actOnRepo, actOnTicket, type FoundryRepoAction, addIdea, isRefusal, paused, setPaused, type FoundryAction } from '../control.ts';
import { UNTIL_ENABLED, type Log } from '../dispatcher.ts';
import type { Ticket, TicketStatus } from '../pipeline.ts';
import type { Store } from '../store.ts';
import { clip } from '../text.ts';
import { agentName, doneCard, draftCard, planCard, progressCard, questionCard, questionsOf, statusCard, stuckCard, type Card } from './cards.ts';
import { claimLink, readLink, type PhoneLink } from './link.ts';
import { PhoneMemory, type Context, type TextUse } from './memory.ts';
import { isMergeNews, mergeCard, offerCard, offerDue, summaryCard, yoursCard } from './mergeCards.ts';
import { dayOf } from '../upkeep.ts';
import { Telegram, TelegramError, type Send, type Update } from './telegram.ts';

const PACE: Pace = { notifyMs: 3_000, retryMs: 5_000 };
const MAX_RETRY_MS = 60_000;
/** One failure is often just a dropped connection, or the last Foundry still letting go of the bot. */
const FAILURES_BEFORE_PROBLEM = 3;
const MAX_LABEL = 60;
const NEEDS_OWNER: readonly TicketStatus[] = ['needs_answer', 'proposed', 'blocked', 'yours'];
/** Finished work is announced with a verdict, but not held back for long if there is none. */
const VERDICT_WAIT_MS = 2 * 60_000;
/** A machine that was off at the summary hour still sends it, but not much later. */
const SUMMARY_LATE_HOURS = 3;

const COMMANDS = [
  ['status', 'What is running, queued or waiting for you'], ['idea', 'Describe something to build'], ['show', 'Open one ticket: /show 5'],
  ['stop', 'Stop a ticket and keep its work: /stop 5'], ['retry', 'Run a stopped or stuck ticket again: /retry 5'],
  ['steer', 'Correct the work, also while it runs: /steer 5 use the existing client'], ['takeover', 'Do a ticket yourself: /takeover 5'], ['handback', 'Give it back: /handback 5'],
  ['pause', 'Start nothing new'], ['resume', 'Carry on'], ['help', 'What I can do'],
] as const;
const HELP = `Send me an idea in your own words. An agent reads the repo, asks what it needs to know, and writes a plan. Nothing is built until you approve it.\n\n${COMMANDS.map(([name, text]) => `/${name}: ${text}`).join('\n')}`;

export interface PhoneDeps { readonly home: string; readonly store: Store; readonly log: Log; readonly now: () => number; readonly send?: Send; readonly pace?: Pace }
/** How often to look for news, and how long to wait after a first failure. */
interface Pace { readonly notifyMs: number; readonly retryMs: number }
interface Owner { readonly bot: Telegram; readonly chat: number }
interface LinkedOwner extends Owner { readonly linkedAt: number }

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Lets one linked Telegram account run Foundry. Everything goes through the same checks as Waystation's tab. */
export class PhoneBot {
  private readonly deps: PhoneDeps;
  private readonly memory: PhoneMemory;
  private readonly pace: Pace;
  private readonly stopping = new AbortController();
  /** Being sent right now: messages and alerts are handled side by side, and must not both send one. */
  private readonly telling = new Set<string>();
  private loops: Promise<unknown> = Promise.resolve();

  constructor(deps: PhoneDeps) {
    this.deps = deps;
    this.pace = deps.pace ?? PACE;
    this.memory = new PhoneMemory(deps.home);
    // Whatever was wrong last time has to show up again to count.
    this.memory.setProblem('');
  }

  start(): void {
    this.loops = Promise.all([this.repeat(() => this.receive()), this.repeat(async () => { await this.notify(); return this.pace.notifyMs; })])
      // Foundry's work matters more than its bot.
      .catch((error: unknown) => { this.deps.log('the phone bot stopped', { error: messageOf(error) }); });
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    await this.loops;
    const link = readLink(this.deps.home);
    if (link?.owner) await new Telegram(link.token, this.deps.send).message(link.owner.id, { text: 'Foundry has been switched off. I can’t answer until it is started again in Waystation.' }).catch(() => undefined);
    this.memory.close();
  }

  private wait(ms: number): Promise<void> {
    const { signal } = this.stopping;
    if (signal.aborted) return Promise.resolve();
    return new Promise(resolve => {
      const done = (): void => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, ms);
      signal.addEventListener('abort', done);
    });
  }

  /** Runs `work` until stopped. It says how long to wait before the next round. */
  private async repeat(work: () => Promise<number>): Promise<void> {
    let failures = 0;
    while (!this.stopping.signal.aborted) {
      try {
        const pause = await work();
        if (failures) this.memory.setProblem('');
        failures = 0;
        await this.wait(pause);
      } catch (error) {
        if (this.stopping.signal.aborted) return;
        failures += 1;
        if (failures >= FAILURES_BEFORE_PROBLEM) this.report(error, failures === FAILURES_BEFORE_PROBLEM);
        await this.wait(Math.max(error instanceof TelegramError ? error.retryAfterMs : 0, Math.min(this.pace.retryMs * 2 ** (failures - 1), MAX_RETRY_MS)));
      }
    }
  }

  private report(error: unknown, first: boolean): void {
    const code = error instanceof TelegramError ? error.code : -1;
    const problem = code === 401 || code === 404 ? 'Telegram no longer accepts this bot’s token. Disconnect, then connect again.'
      : code === 403 ? 'Telegram will not deliver messages to you. Unblock the bot on your phone.'
        : code === 409 ? 'Another program is using this bot. Give Foundry a bot of its own.' : messageOf(error);
    if (first) this.deps.log('phone trouble', { error: problem });
    try {
      this.memory.setProblem(problem);
    } catch (failure) {
      // A bot that cannot write its notes must not take Foundry down with it.
      this.deps.log('phone problem not saved', { error: messageOf(failure) });
    }
  }

  private botFor(link: PhoneLink): Telegram { return new Telegram(link.token, this.deps.send, this.stopping.signal); }

  private owner(): LinkedOwner | null {
    const link = readLink(this.deps.home);
    // In a private chat, the chat has the same number as the person.
    return link?.owner ? { bot: this.botFor(link), chat: link.owner.id, linkedAt: link.linkedAt } : null;
  }

  /** One long wait for messages. */
  private async receive(): Promise<number> {
    const link = readLink(this.deps.home);
    if (!link || (!link.owner && this.deps.now() > link.codeExpires)) return this.pace.notifyMs;
    const botId = link.token.split(':')[0]!;
    const updates = await this.botFor(link).updates(this.memory.offset(botId));
    for (const update of updates) {
      // The rest is handled after the next start.
      if (this.stopping.signal.aborted) break;
      // Before acting, so a crash cannot make one message run twice.
      this.memory.setOffset(botId, update.update_id + 1);
      await this.handle(update, link.token);
    }
    return 0;
  }

  private async handle(update: Update, token: string): Promise<void> {
    // Read again: the owner may have been changed or removed while this message was on its way.
    const link = readLink(this.deps.home);
    if (link?.token !== token) return;
    const { message, callback_query: press } = update;
    const from = message?.from ?? press?.from;
    const chat = (message ?? press?.message)?.chat;
    // Strangers get no reply, so they learn nothing about the bot.
    if (!from || chat?.type !== 'private' || chat.id !== from.id) return;
    const bot = this.botFor(link);
    if (!link.owner) return this.link(bot, from.id, from.first_name, message?.text ?? '');
    if (link.owner.id !== from.id) return;
    const owner = { bot, chat: chat.id };
    try {
      if (press) await this.pressed(owner, press.id, press.message.message_id, press.data);
      else if (message) await this.said(owner, message.text, message.reply_to_message?.message_id);
    } catch (error) {
      if (!isRefusal(error)) this.deps.log('phone message failed', { error: messageOf(error) });
      if (error instanceof TelegramError) return;
      await this.say(owner, isRefusal(error) ? messageOf(error) : 'Something went wrong here, so that may not have worked. Send /status to check.').catch(() => undefined);
    }
  }

  private async link(bot: Telegram, id: number, name: string, text: string): Promise<void> {
    const code = /^\/start\s+(\S+)$/.exec(text.trim())?.[1];
    if (!code || !claimLink(this.deps.home, code, { id, name: clip(name, MAX_LABEL) }, this.deps.now())) return;
    this.memory.startOver();
    this.deps.log('phone linked');
    // The link already holds, so a hiccup here only costs the greeting.
    await bot.setCommands(COMMANDS).catch(() => undefined);
    await bot.message(id, { text: `Linked. Foundry now obeys only this account.\n\n${HELP}` }).catch(() => undefined);
  }

  private async say(owner: Owner, card: Card | string): Promise<void> {
    const { context, ...outgoing }: Card = typeof card === 'string' ? { text: card } : card;
    const messages = await owner.bot.message(owner.chat, outgoing);
    if (context) this.memory.remember(messages, context);
  }

  // Messages

  private async said(owner: Owner, text: string | undefined, replyTo: number | undefined): Promise<void> {
    if (!text?.trim()) return this.say(owner, 'I can only read text so far.');
    const command = /^\/([a-z]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text.trim());
    if (command) return this.command(owner, command[1]!.toLowerCase(), command[2]?.trim() ?? '');
    const context = replyTo === undefined ? undefined : this.memory.context(replyTo);
    if (context?.kind === 'question') return this.answer(owner, context, text);
    if (context?.kind === 'revise' || context?.kind === 'plan') return this.revise(owner, context, text);
    const open = this.deps.store.tickets(['needs_answer']).map(({ id, epoch }): TextUse => ({ answer: id, epoch }));
    return this.unclear(owner, text, open, replyTo !== undefined);
  }

  private async command(owner: Owner, name: string, rest: string): Promise<void> {
    switch (name) {
      case 'status': return this.say(owner, statusCard(foundryBoard(this.deps.home, this.deps.now()), this.deps.now()));
      case 'idea': return rest ? this.unclear(owner, rest, []) : this.say(owner, 'Send the idea as a message, in your own words.');
      case 'show': return this.show(owner, this.ticketIn(rest, name));
      case 'stop': case 'retry': {
        const { id } = this.ticketIn(rest, name);
        this.act(id, { action: name });
        return this.say(owner, name === 'stop' ? `Stopped #${id}. Its work is kept. Send /retry ${id} to carry on.` : this.queued(id));
      }
      case 'steer': {
        const [, number = '', note = ''] = /^(\S+)\s*([\s\S]*)$/.exec(rest) ?? [];
        const { id } = this.ticketIn(number, name);
        if (!note.trim()) throw new ControlError(`Say what should change too, like /steer ${id} use the existing client.`);
        this.act(id, { action: 'steer', text: note });
        return this.say(owner, `An agent will carry on with #${id} and your note. The work so far is kept.${this.pausedNote()}`);
      }
      case 'takeover': {
        const { id } = this.ticketIn(rest, name);
        this.act(id, { action: 'take_over' });
        return this.say(owner, `#${id} is on its way to you. I’ll tell you when its branch is ready.${this.pausedNote()}`);
      }
      case 'handback': {
        const { id } = this.ticketIn(rest, name);
        return this.handBack(owner, id);
      }
      case 'pause': case 'resume': {
        setPaused(this.deps.home, name === 'pause');
        this.deps.log(name === 'pause' ? 'paused from the phone' : 'resumed from the phone');
        return this.say(owner, name === 'pause' ? 'Paused. Work already running finishes its step, and nothing new starts. Send /resume to carry on.' : 'Carrying on.');
      }
      default: return this.say(owner, HELP);
    }
  }

  private async handBack(owner: Owner, id: number): Promise<void> {
    this.act(id, { action: 'hand_back' });
    return this.say(owner, `Thanks. #${id} goes through the checks and a review.${this.pausedNote()}`);
  }

  private ticketIn(text: string, command: string): Ticket {
    const id = /^#?(\d{1,9})$/.exec(text)?.[1];
    if (!id) throw new ControlError(`Add the ticket’s number, like /${command} 5. Send /status to see them.`);
    return this.deps.store.ticket(Number(id));
  }

  private async show(owner: Owner, ticket: Ticket): Promise<void> {
    switch (ticket.status) {
      case 'done': {
        const record = this.deps.store.merge(ticket.id);
        const decided = record && record.sha === ticket.candidate && record.status !== 'waiting' && record.status !== 'queued' && record.status !== 'declined';
        return this.say(owner, decided ? mergeCard(ticket, record) : doneCard(ticket, await this.changedFiles(ticket), record));
      }
      case 'draft': return this.say(owner, draftCard(ticket));
      case 'stopped': return this.say(owner, stuckCard(ticket));
      default: {
        const card = foundryBoard(this.deps.home, this.deps.now()).tickets.find(entry => entry.id === ticket.id)!;
        return this.say(owner, this.needsOwner(ticket) ?? progressCard(ticket, card, this.deps.now()));
      }
    }
  }

  private needsOwner(ticket: Ticket): Card | null {
    if (ticket.status === 'needs_answer') return questionCard(ticket, this.memory.answers(ticket.id, ticket.epoch));
    if (ticket.status === 'proposed') return planCard(ticket);
    if (ticket.status === 'yours') return yoursCard(ticket);
    return ticket.status === 'blocked' ? stuckCard(ticket) : null;
  }

  private async changedFiles(ticket: Ticket): Promise<readonly { readonly path: string }[]> {
    try {
      return (await foundryChanges(this.deps.home, ticket.id)).files;
    } catch (error) {
      this.deps.log('could not list changed files', { ticket: ticket.id, error: messageOf(error) });
      return [];
    }
  }

  /** New text could be an idea for any repo, or an answer someone forgot to send as a reply. Asks when there is a choice, or when it was a reply to something else. */
  private async unclear(owner: Owner, text: string, open: readonly TextUse[], wasReply = false): Promise<void> {
    const repos = loadConfig(this.deps.home).repos.map(({ name }): TextUse => ({ idea: name }));
    if (!repos.length) return this.say(owner, 'There is no repo to work on yet. Add one in Waystation’s Foundry tab.');
    const choices = [...open, ...repos];
    if (choices.length === 1 && !wasReply) return this.use(owner, text, choices[0]!);
    const buttons = choices.map((choice, index) => ({ label: clip('answer' in choice ? `Answer for #${choice.answer}` : `New idea for ${choice.idea}`, MAX_LABEL), data: `use:${index}` }));
    return this.say(owner, { text: wasReply ? 'I can’t tell what that replies to. What is it? If it is neither, ignore this and send /status.' : open.length ? 'What is this?' : 'Which repo is this idea for?', buttons, context: { kind: 'text', text, choices } });
  }

  private async use(owner: Owner, text: string, choice: TextUse): Promise<void> {
    if ('answer' in choice) return this.answer(owner, { id: choice.answer, epoch: choice.epoch, answers: this.memory.answers(choice.answer, choice.epoch) }, text);
    const id = addIdea(this.deps.home, { repo: choice.idea, text }, this.deps.now());
    return this.say(owner, `Added as #${id} for ${choice.idea}. I’ll message you with questions or a plan.${this.pausedNote()}`);
  }

  // Buttons

  private async pressed(owner: Owner, query: string, message: number, data: string): Promise<void> {
    // Only stops the button's spinner. Telegram refuses it for old presses, which still count.
    await owner.bot.acknowledge(query).catch(() => undefined);
    const context = this.memory.context(message);
    if (!context) throw new ControlError('That message is out of date. Send /status to see where things stand.');
    if (data === 'own' && context.kind === 'question') return this.say(owner, { text: `Write your answer for #${context.id}.`, asksForReply: true, context });
    if (data === 'change' && context.kind === 'plan') return this.say(owner, { text: `What should change in the plan for #${context.id}?`, asksForReply: true, context: { kind: 'revise', id: context.id, epoch: context.epoch } });
    let settled = true;
    try {
      await this.choose(owner, context, data);
    } catch (error) {
      settled = isRefusal(error);
      throw error;
    } finally {
      if (settled) {
        this.memory.forget(message);
        await owner.bot.removeButtons(owner.chat, message).catch(() => undefined);
      }
    }
  }

  private async choose(owner: Owner, context: Context, data: string): Promise<void> {
    const index = Number(data.split(':')[1]);
    if (context.kind === 'text') {
      const choice = context.choices[index];
      if (choice) return this.use(owner, context.text, choice);
    } else if (context.kind === 'question') {
      const option = questionsOf(this.current(context, ['needs_answer']))[context.answers.length]?.options[index];
      if (option !== undefined) return this.answer(owner, context, option);
    } else if (context.kind === 'repo') {
      return data === 'keep' ? this.say(owner, 'I’ll keep asking.') : this.decideRepo(owner, context.repo, data);
    } else if (context.kind === 'done' || context.kind === 'merge') {
      return data === 'carry_on' ? this.decideRepo(owner, context.repo, data, context.id) : this.decideMerge(owner, context, data);
    } else if (context.kind === 'yours') {
      this.current(context, ['yours']);
      if (data === 'hand_back') return this.handBack(owner, context.id);
      if (data === 'stop') { this.act(context.id, { action: 'stop' }); return this.say(owner, `Stopped #${context.id}. Send /retry ${context.id} to bring it back.`); }
    } else if (context.kind !== 'revise') {
      return this.decide(owner, context, data);
    }
    throw new ControlError('That button no longer works. Send /status to see where things stand.');
  }

  private async decide(owner: Owner, context: Extract<Context, { kind: 'plan' | 'draft' | 'stuck' }>, data: string): Promise<void> {
    const { id, kind } = context;
    this.current(context, kind === 'plan' ? ['proposed'] : kind === 'draft' ? ['draft'] : ['blocked', 'stopped']);
    if (data === 'approve' && kind === 'plan') {
      this.act(id, { action: 'accept', hash: context.hash });
      const made = this.deps.store.tickets().filter(ticket => ticket.parent === id);
      return this.say(owner, `Approved. Queued ${made.map(ticket => `#${ticket.id}`).join(', ')}. I’ll tell you as each one finishes.${this.pausedNote()}`);
    }
    if (data === 'approve' && kind === 'draft') this.act(id, { action: 'approve', hash: context.hash });
    else if (data === 'overrule' && kind === 'stuck' && context.sha) {
      this.act(id, { action: 'overrule', sha: context.sha });
      return this.say(owner, `#${id} will be published as it is.${this.pausedNote()}`);
    }
    else if (data === 'retry' || data === 'fresh') this.act(id, { action: 'retry', fresh: data === 'fresh' });
    else if (data === 'stop') {
      this.act(id, { action: 'stop' });
      return this.say(owner, `Stopped #${id}. Send /retry ${id} to bring it back.`);
    }
    else throw new ControlError('That button no longer works. Send /status to see where things stand.');
    return this.say(owner, this.queued(id));
  }

  private async decideMerge(owner: Owner, { id, sha }: { readonly id: number; readonly sha: string }, data: string): Promise<void> {
    if (data !== 'merge' && data !== 'decline' && data !== 'revert') throw new ControlError('That button no longer works. Send /status to see where things stand.');
    this.act(id, { action: data, sha });
    const said = { merge: `I’ll merge #${id} once its checks pass together with the newest main.${this.pausedNote()}`, decline: `#${id} is left to you.`, revert: `Undoing the merge of #${id}.` };
    return this.say(owner, said[data]);
  }

  private async decideRepo(owner: Owner, repo: string, action: string, ticketId?: number): Promise<void> {
    actOnRepo(this.deps.home, { repo, action: action as RepoAction, ...(ticketId ? { ticketId } : {}) } as FoundryRepoAction);
    return this.say(owner, action === 'auto_on' ? `I’ll merge low-risk work in ${repo} by myself. You can turn that off in Waystation.` : `Work in ${repo} goes on.`);
  }

  /** The ticket, if it is still where the message on screen left it. */
  private current({ id, epoch }: { readonly id: number; readonly epoch: number }, statuses: readonly TicketStatus[]): Ticket {
    const ticket = this.deps.store.ticket(id);
    if (ticket.epoch !== epoch || !statuses.includes(ticket.status)) throw new ControlError(`#${id} has moved on since that message. Send /show ${id} to see it.`);
    return ticket;
  }

  private act(id: number, action: FoundryAction): void { actOnTicket(this.deps.home, id, action, this.deps.now()); }

  private queued(id: number): string {
    return this.deps.store.ticket(id).status === 'draft' ? `#${id} is a draft again. Send /show ${id} to approve it.` : `#${id} is queued.${this.pausedNote()}`;
  }

  private pausedNote(): string { return paused(this.deps.home) ? ' Foundry is paused, so it starts after /resume.' : ''; }

  // Answers

  private async answer(owner: Owner, context: Pick<Extract<Context, { kind: 'question' }>, 'id' | 'epoch' | 'answers'>, text: string): Promise<void> {
    const ticket = this.current(context, ['needs_answer']);
    const answers = [...context.answers, text.trim()];
    if (answers.length < questionsOf(ticket).length) {
      this.memory.setAnswers(ticket.id, ticket.epoch, answers);
      // Told like an alert, so if this fails to arrive the next question still comes later.
      return this.tell(ticket);
    }
    this.act(ticket.id, ticket.kind === 'idea' ? { action: 'answers', epoch: ticket.epoch, texts: answers } : { action: 'answer', epoch: ticket.epoch, text: answers[0]! });
    this.memory.forgetAnswers(ticket.id);
    return this.say(owner, `Thanks. #${ticket.id} is back with an agent.${this.pausedNote()}`);
  }

  private async revise(owner: Owner, { id, epoch }: { readonly id: number; readonly epoch: number }, text: string): Promise<void> {
    this.current({ id, epoch }, ['proposed']);
    this.act(id, { action: 'revise', epoch, text });
    return this.say(owner, `An agent will rework the plan for #${id}.${this.pausedNote()}`);
  }

  // Alerts

  /** Compares what is true now with what the owner was last told, so a crash or a lost connection only delays an alert. */
  private async notify(): Promise<void> {
    const linkedAt = this.owner()?.linkedAt;
    if (linkedAt === undefined) return;
    for (const ticket of this.deps.store.tickets([...NEEDS_OWNER, 'done'])) {
      if (ticket.status !== 'done' || (ticket.kind === 'ticket' && ticket.updatedAt >= linkedAt && this.isJudged(ticket))) await this.tell(ticket);
    }
    await this.notifyMerges(linkedAt);
    await this.summarise();
    const blocks = this.deps.store.vendorBlocks(this.deps.now()).filter(block => block.until === UNTIL_ENABLED);
    for (const name of VENDOR_NAMES) {
      if (!blocks.some(block => block.vendor === name)) this.memory.forgetTold(`agent:${name}`);
      else await this.tellOnce(`agent:${name}`, 'login', () => ({ text: `${agentName(name)} needs a new login, so it has stopped working. On the machine, run:\nnpm run foundry -- login ${name}` }));
    }
  }

  private isJudged(ticket: Ticket): boolean {
    const judges = loadConfig(this.deps.home).repos.some(repo => repo.name === ticket.repo && repo.merge);
    return !judges || this.deps.store.merge(ticket.id)?.sha === ticket.candidate || this.deps.now() - ticket.updatedAt > VERDICT_WAIT_MS;
  }

  private async notifyMerges(linkedAt: number): Promise<void> {
    const { store } = this.deps;
    for (const record of store.merges().filter(entry => entry.since >= linkedAt && isMergeNews(entry))) {
      const ticket = store.ticket(record.ticketId);
      if (ticket.candidate === record.sha) await this.tellOnce(`merge:${record.ticketId}`, String(record.since), () => mergeCard(ticket, record), `#${ticket.id} has news about its merge. Open it in Waystation’s Foundry tab.`);
    }
    for (const { name } of loadConfig(this.deps.home).repos) {
      const state = store.repoState(name);
      if (offerDue(state)) await this.tellOnce(`offer:${name}`, 'made', () => offerCard(state));
      else if (!state.auto) this.memory.forgetTold(`offer:${name}`);
    }
  }

  private async summarise(): Promise<void> {
    const { home, now } = this.deps;
    const { summaryHour } = loadConfig(home).upkeep;
    const hour = new Date(now()).getHours();
    if (summaryHour === null || hour < summaryHour || hour >= summaryHour + SUMMARY_LATE_HOURS || this.memory.told('summary', dayOf(now()))) return;
    const card = summaryCard(foundryBoard(home, now()), now());
    if (card) await this.tellOnce('summary', dayOf(now()), () => card);
  }

  private tell(ticket: Ticket): Promise<void> {
    const { id, status, epoch, updatedAt } = ticket;
    // A verdict that comes late is worth a second message.
    const judged = status === 'done' && this.deps.store.merge(id)?.sha === ticket.candidate;
    const answered = status === 'needs_answer' ? this.memory.answers(id, epoch).length : 0;
    const fallback = `#${id} has news that could not be shown here. Open it in Waystation’s Foundry tab.`;
    return this.tellOnce(`ticket:${id}`, `${status}:${epoch}:${updatedAt}:${answered}${judged ? ':judged' : ''}`, () => this.needsOwner(ticket) ?? doneCard(ticket, [], this.deps.store.merge(id)), fallback);
  }

  private async tellOnce(subject: string, what: string, card: () => Card, fallback?: string): Promise<void> {
    // Read each time: the owner may just have disconnected a lost phone.
    const owner = this.owner();
    if (!owner || this.telling.has(subject) || this.memory.told(subject, what) || this.stopping.signal.aborted) return;
    this.telling.add(subject);
    try {
      await this.say(owner, card());
    } catch (error) {
      if (!(error instanceof TelegramError) || error.code !== 400) throw error;
      // Telegram will never take this message, so trying again would hold up everything behind it.
      this.deps.log('phone alert refused', { subject, error: error.message });
      if (fallback) await this.say(owner, fallback);
    } finally {
      this.telling.delete(subject);
    }
    this.memory.setTold(subject, what);
  }
}
