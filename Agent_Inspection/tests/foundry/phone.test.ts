import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { foundryRoutes } from '../../daemon/api/routes/foundry.ts';
import { foundryBoard } from '../../daemon/foundry/board.ts';
import { paused } from '../../daemon/foundry/control.ts';
import { UNTIL_ENABLED } from '../../daemon/foundry/dispatcher.ts';
import { PhoneBot } from '../../daemon/foundry/phone/bot.ts';
import { connectPhone, disconnectPhone, phoneState } from '../../daemon/foundry/phone/link.ts';
import { Store } from '../../daemon/foundry/store.ts';
import { clip, visible } from '../../daemon/foundry/text.ts';
import { REFINE_OUTPUT } from '../../daemon/foundry/refine.ts';
import { splitText, type Send } from '../../daemon/foundry/phone/telegram.ts';
import { approvalHash, type Question, type TicketEvent } from '../../daemon/foundry/pipeline.ts';
import { requiredRole } from '../../daemon/remote/access.ts';
import { tempDir } from './helpers.ts';
import { world } from './world.ts';

const TOKEN = `123456:${'a'.repeat(35)}`;
const ME = 42;
interface Sent { readonly id: number; readonly text: string; readonly buttons: readonly { text: string; callback_data: string }[]; readonly asks: boolean }

/** Stands in for Telegram's servers. */
class FakeTelegram {
  sent: Sent[] = [];
  calls: string[] = [];
  webhook = '';
  /** Error codes for the next calls of a method. */
  failures: Record<string, number[]> = {};
  retryAfter: number | undefined;
  private queue: Record<string, unknown>[] = [];
  private next = 1;

  readonly send = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split('/').at(-1)!;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    this.calls = [...this.calls, method];
    const failure = this.failures[method]?.shift();
    if (failure === 0) throw new Error(`connect failed ${String(url)}`);
    if (failure) return Response.json({ ok: false, error_code: failure, description: 'refused', parameters: { retry_after: this.retryAfter } });
    return Response.json({ ok: true, result: await this.answer(method, body, init?.signal) });
  }) as Send;

  private async answer(method: string, body: Record<string, unknown>, signal: AbortSignal | null | undefined): Promise<unknown> {
    if (method === 'getMe') return { username: 'my_foundry_bot' };
    if (method === 'getWebhookInfo') return { url: this.webhook };
    if (method === 'getUpdates') {
      this.queue = this.queue.filter(update => Number(update.update_id) >= Number(body.offset));
      if (!this.queue.length) await new Promise<void>(resolve => { const timer = setTimeout(resolve, 20); signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }); });
      return this.queue;
    }
    if (method !== 'sendMessage') return true;
    const markup = body.reply_markup as { inline_keyboard?: { text: string; callback_data: string }[][]; force_reply?: boolean } | undefined;
    const message = { id: 1_000 + this.sent.length, text: String(body.text), buttons: (markup?.inline_keyboard ?? []).flat(), asks: Boolean(markup?.force_reply) };
    this.sent = [...this.sent, message];
    return { message_id: message.id };
  }

  private push(update: Record<string, unknown>): void { this.queue = [...this.queue, { update_id: this.next, ...update }]; this.next += 1; }

  say(text: string | undefined, { from = ME, chat = from, type = 'private', replyTo }: { from?: number; chat?: number; type?: string; replyTo?: number } = {}): void {
    this.push({ message: { message_id: this.next, chat: { id: chat, type }, from: { id: from, first_name: 'Sam' }, text, ...(replyTo ? { reply_to_message: { message_id: replyTo } } : {}) } });
  }

  press(message: Sent, label: RegExp, from = ME): void {
    const data = message.buttons.find(button => label.test(button.text))?.callback_data;
    if (!data) throw new Error(`No button ${label} on: ${message.text}`);
    this.push({ callback_query: { id: 'q', from: { id: from, first_name: 'Sam' }, data, message: { message_id: message.id, chat: { id: from, type: 'private' } } } });
  }

  junk(): void { this.push({ message: { strange: true } }); }
}

const started: PhoneBot[] = [];
afterEach(async () => { await Promise.all(started.splice(0).map(bot => bot.stop())); });

const question = (text: string, options: string[] = []): Question => ({ text, options, recommendation: options[0] ?? '' });
const plan = { spec: 'Short URL names.', outOfScope: ['Old posts'], tickets: [{ title: 'Add a helper', body: 'In src.', acceptance: ['It works'], after: null }, { title: 'Use it', body: 'Everywhere.', acceptance: ['Used'], after: 1 }] };

async function phone({ repos = ['me/pilot'], linked = true, merge = false }: { repos?: string[]; linked?: boolean; merge?: boolean } = {}) {
  const home = tempDir();
  writeFileSync(join(home, 'config.yml'), `repos:${repos.map(name => `\n  - { name: ${name}, remote: /nowhere, publish: branch, merge: ${merge} }`).join('')}\nupkeep: { summaryHour: null }\n`);
  mkdirSync(join(home, 'secrets'));
  const telegram = new FakeTelegram();
  const store = new Store(join(home, 'foundry.db'));
  const logs: string[] = [];
  const launch = (): PhoneBot => {
    const bot = new PhoneBot({ home, store, log: (message, fields) => { logs.push(`${message} ${JSON.stringify(fields ?? {})}`); }, now: Date.now, send: telegram.send, pace: { notifyMs: 50, retryMs: 20 } });
    started.push(bot);
    bot.start();
    return bot;
  };
  const heard = async (text: RegExp): Promise<Sent> => {
    await expect.poll(() => telegram.sent.some(message => text.test(message.text)), { timeout: 20_000 }).toBe(true);
    return telegram.sent.findLast(message => text.test(message.text))!;
  };
  const apply = (id: number, event: TicketEvent): void => { store.applyEvent(id, event, Date.now()); };
  await connectPhone(home, { token: TOKEN }, Date.now(), telegram.send);
  const code = phoneState(home, Date.now()).code!;
  const bot = launch();
  if (linked) { telegram.say(`/start ${code}`); await heard(/^Linked/); }
  return { home, telegram, store, logs, code, bot, launch, heard, apply };
}

describe('linking', () => {
  test('only the right code links, once, and strangers get silence', async () => {
    const { home, telegram, heard, code } = await phone({ linked: false });
    telegram.say('/start 0000000000000000', { from: 7 });
    telegram.say('/status', { from: 7 });
    telegram.say(`/start ${code}`, { chat: -5, type: 'group' });
    telegram.junk();
    telegram.say(`/start ${code}`);
    await heard(/^Linked/);
    expect(telegram.sent).toHaveLength(1);
    expect(phoneState(home, Date.now())).toMatchObject({ status: 'linked', name: 'Sam', code: null });
    telegram.say(`/start ${code}`, { from: 7 });
    telegram.say('/pause', { from: 7 });
    telegram.say('/help');
    await heard(/^Send me an idea/);
    expect(telegram.sent).toHaveLength(2);
    expect(paused(home)).toBe(false);
  });

  test('an old code does nothing, and disconnecting ends control at once', async () => {
    const { home, telegram, heard } = await phone();
    disconnectPhone(home);
    telegram.say('/pause');
    await new Promise(resolve => { setTimeout(resolve, 200); });
    expect(paused(home)).toBe(false);
    expect(telegram.sent.filter(message => /Paused/.test(message.text))).toEqual([]);
    await connectPhone(home, { token: TOKEN }, Date.now() - 60 * 60_000, telegram.send);
    expect(phoneState(home, Date.now())).toMatchObject({ status: 'expired', code: null });
    await connectPhone(home, {}, Date.now(), telegram.send);
    expect(phoneState(home, Date.now()).status).toBe('waiting');
    telegram.say(`/start ${phoneState(home, Date.now()).code}`);
    await expect.poll(() => phoneState(home, Date.now()).status, { timeout: 20_000 }).toBe('linked');
    await heard(/^Linked/);
    await expect(connectPhone(home, {}, Date.now(), telegram.send)).rejects.toThrow('already linked');
    expect(phoneState(home, Date.now()).status).toBe('linked');
  });

  test('the tab refuses bad tokens and never shows the token', async () => {
    const home = tempDir();
    writeFileSync(join(home, 'config.yml'), 'repos: []\n');
    const telegram = new FakeTelegram();
    await expect(connectPhone(home, {}, 1, telegram.send)).rejects.toThrow('Paste the bot token');
    await expect(connectPhone(home, { token: 'nope' }, 1, telegram.send)).rejects.toThrow('does not look like a bot token');
    telegram.failures = { getMe: [401, 0] };
    await expect(connectPhone(home, { token: TOKEN }, 1, telegram.send)).rejects.toThrow('does not accept this token');
    await expect(connectPhone(home, { token: TOKEN }, 1, telegram.send)).rejects.toThrow(/^Telegram could not be reached\.$/);
    telegram.webhook = 'https://example.com';
    await expect(connectPhone(home, { token: TOKEN }, 1, telegram.send)).rejects.toThrow('Another service');
    expect(phoneState(home, 1).status).toBe('off');
    telegram.webhook = '';
    await connectPhone(home, { token: TOKEN }, Date.now(), telegram.send);
    expect(JSON.stringify(foundryBoard(home, Date.now()))).not.toContain('a'.repeat(35));
  });

  test('remote devices need full access for all of it', () => {
    ['pause', 'resume', 'phone/connect', 'phone/disconnect'].forEach(path => expect(requiredRole('POST', `/api/foundry/${path}`)).toBe('full'));
    // The board carries the one-time code.
    expect(requiredRole('GET', '/api/foundry')).toBe('full');
  });
});

describe('from idea to queued tickets', () => {
  test('asks one question at a time, shows the whole plan, and queues what was approved', async () => {
    const { telegram, store, heard, apply } = await phone();
    telegram.say('Friendly URLs for blog posts');
    await heard(/Added as #1 for me\/pilot/);
    expect(store.ticket(1)).toMatchObject({ kind: 'idea', status: 'refine', body: 'Friendly URLs for blog posts' });

    apply(1, { kind: 'asked', questions: [question('Keep accents?', ['Yes', 'No']), question('Any limit?')] });
    telegram.press(await heard(/Question 1 of 2[\s\S]*Keep accents\?/), /No/);
    const second = await heard(/Question 2 of 2[\s\S]*Any limit\?/);
    expect(store.ticket(1).status).toBe('needs_answer');
    telegram.press(second, /own words/);
    const prompt = await heard(/Write your answer for #1/);
    expect(prompt.asks).toBe(true);
    telegram.say('60 characters', { replyTo: prompt.id });
    await heard(/#1 is back with an agent/);
    expect(store.ticket(1).decisions).toEqual([{ question: 'Keep accents?', answer: 'No' }, { question: 'Any limit?', answer: '60 characters' }]);

    apply(1, { kind: 'proposed', plan });
    const first = await heard(/The plan is ready[\s\S]*TICKET 2 OF 2: Use it/);
    telegram.press(first, /Ask for changes/);
    telegram.say('Keep digits', { replyTo: (await heard(/What should change/)).id });
    await heard(/rework the plan/);
    expect(store.ticket(1).status).toBe('refine');

    apply(1, { kind: 'proposed', plan: { ...plan, spec: 'Digits stay.' } });
    const better = await heard(/Digits stay/);
    telegram.press(first, /Approve/);
    await heard(/#1 has moved on/);
    expect(store.ticket(1).status).toBe('proposed');
    telegram.press(better, /Approve and queue all 2/);
    await heard(/Approved\. Queued #2, #3/);
    expect([2, 3].map(id => store.ticket(id).status)).toEqual(['build', 'build']);
    expect(telegram.calls).toContain('editMessageReplyMarkup');
  });

  test('asks which repo, and offers to use loose text as the answer', async () => {
    const { telegram, store, heard, apply } = await phone({ repos: ['me/one', 'me/two'] });
    telegram.say('/idea Friendly URLs please');
    const which = await heard(/Which repo/);
    expect(which.buttons.map(button => button.text)).toEqual(['New idea for me/one', 'New idea for me/two']);
    telegram.press(which, /two/);
    await heard(/Added as #1 for me\/two/);
    apply(1, { kind: 'asked', questions: [question('Keep accents?')] });
    await heard(/Keep accents/);
    telegram.say('Yes, keep them');
    telegram.press(await heard(/What is this\?/), /Answer for #1/);
    await heard(/back with an agent/);
    expect(store.ticket(1).decisions[0]!.answer).toBe('Yes, keep them');
    telegram.press(which, /one/);
    await heard(/out of date/);
    expect(store.tickets()).toHaveLength(1);
  });

  test('an answer survives when the next question cannot be sent', async () => {
    const { telegram, store, heard, apply } = await phone();
    telegram.say('Friendly URLs for posts'); await heard(/Added as #1/);
    apply(1, { kind: 'asked', questions: [question('Keep accents?', ['Yes', 'No']), question('Any limit?', ['None', '60'])] });
    const first = await heard(/Keep accents/);
    telegram.failures = { sendMessage: [0] };
    telegram.press(first, /No/);
    telegram.press(await heard(/Question 2 of 2/), /60/);
    await heard(/back with an agent/);
    expect(store.ticket(1).decisions.map(entry => entry.answer)).toEqual(['No', '60']);
    expect(telegram.sent.filter(message => /Question 2 of 2/.test(message.text))).toHaveLength(1);
  });

  test('a reply to something else is never taken as an idea without asking', async () => {
    const { telegram, store, heard } = await phone();
    telegram.say('/status');
    telegram.say('Drop all of that please', { replyTo: (await heard(/Foundry is running/)).id });
    expect((await heard(/can’t tell what that replies to/)).buttons.map(button => button.text)).toEqual(['New idea for me/pilot']);
    expect(store.tickets()).toEqual([]);
  });

  test('a long plan arrives whole despite Telegram asking to slow down, and any part of it takes a reply', async () => {
    const { telegram, store, heard, apply } = await phone();
    telegram.say('Friendly URLs for posts'); await heard(/Added as #1/);
    const before = telegram.sent.length;
    telegram.failures = { sendMessage: [429] };
    telegram.retryAfter = 0.05;
    apply(1, { kind: 'proposed', plan: { ...plan, spec: 'word '.repeat(1_500) } });
    const last = await heard(/TICKET 2 OF 2/);
    const parts = telegram.sent.slice(before);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts[0]!.text).toContain('me/pilot');
    expect(parts.filter(part => part.buttons.length)).toEqual([last]);
    telegram.say('Shorter please', { replyTo: parts[0]!.id });
    await heard(/rework the plan/);
    expect(store.ticket(1).decisions[0]!.answer).toBe('Shorter please');
  });

  test('a plan too long to read on a phone cannot be approved there', async () => {
    const { telegram, heard, apply } = await phone();
    telegram.say('Friendly URLs for posts'); await heard(/Added as #1/);
    apply(1, { kind: 'proposed', plan: { ...plan, spec: 'word '.repeat(5_000) } });
    expect((await heard(/too long to approve here/)).buttons.map(button => button.text)).toEqual(['Ask for changes', 'Drop this idea']);
  });

  test('a message Telegram refuses still leaves word', async () => {
    const { telegram, heard, apply } = await phone();
    telegram.say('Friendly URLs for posts'); await heard(/Added as #1/);
    telegram.failures = { sendMessage: [400] };
    apply(1, { kind: 'proposed', plan });
    await heard(/#1 has news that could not be shown/);
  });

  test('refuses what makes no sense, in words', async () => {
    const { telegram, store, heard } = await phone();
    telegram.say('hi'); await heard(/Say a little more/);
    telegram.say(undefined); await heard(/only read text/);
    telegram.say('/show'); await heard(/Add the ticket’s number/);
    telegram.say('/show 9'); await heard(/There is no ticket 9/);
    expect(store.tickets()).toEqual([]);
  });
});

const input = { repo: 'me/pilot', title: 'Add b', body: 'Add b.txt', acceptance: ['b.txt exists'] };
type Phone = Awaited<ReturnType<typeof phone>>;
/** A finished ticket, judged unless `reasons` is null. */
function finish({ store, apply }: Phone, sha: string, reasons: string[] | null = []): number {
  const { id } = store.addTicket(input, Date.now());
  const events: TicketEvent[] = [
    { kind: 'approve', hash: approvalHash(input) }, { kind: 'built', sha, base: 'base', summary: 'Added it.' }, { kind: 'checks_passed' },
    { kind: 'reviewed', review: { by: 'claude', sha, summary: 'Sound.', findings: [] } }, { kind: 'published', url: `/nowhere#foundry/ticket-${id}` },
  ];
  events.forEach(event => apply(id, event));
  if (reasons) store.saveAssessment(store.ticket(id), reasons, Date.now());
  return id;
}

describe('merging and stepping in', () => {
  test('the verdict comes with the result, and agreeing queues exactly that work', async () => {
    const p = await phone({ merge: true });
    const id = finish(p, 'abc', null);
    await new Promise(resolve => { setTimeout(resolve, 300); });
    expect(p.telegram.sent.some(message => /Finished, and/.test(message.text))).toBe(false);
    p.store.saveAssessment(p.store.ticket(id), [], Date.now());
    p.telegram.press(await p.heard(/Finished, and its checks passed[\s\S]*Low risk: I would merge this/), /Agreed/);
    await p.heard(/I’ll merge #1 once/);
    expect(p.store.merge(id)).toMatchObject({ status: 'queued', by: 'you' });
    p.store.applyMerge(p.store.merge(id)!, { kind: 'merge_ready', mergeSha: 'm' }, Date.now());
    p.store.applyMerge(p.store.merge(id)!, { kind: 'merged', watch: true }, Date.now());
    await p.heard(/#1 Add b\nMerged/);
    p.store.applyMerge(p.store.merge(id)!, { kind: 'main_broken', note: 'build fails' }, Date.now());
    const alarm = await p.heard(/main is broken[\s\S]*build fails/);
    p.telegram.say('/status'); await p.heard(/me\/pilot is on hold/);
    p.telegram.press(alarm, /Undo the merge/);
    await p.heard(/Undoing the merge of #1/);
    expect(p.store.merge(id)!.status).toBe('reverting');
  });

  test('risky work lists why, and can be left to the owner', async () => {
    const p = await phone({ merge: true });
    const id = finish(p, 'abc', ['Dependencies: package.json']);
    p.telegram.press(await p.heard(/Look at this before it is merged:\n• Dependencies: package\.json/), /Leave it to me/);
    await p.heard(/left to you/);
    expect(p.store.merge(id)!.status).toBe('declined');
  });

  test('offers to merge by itself after ten agreements, and carries on after a false alarm', async () => {
    const p = await phone({ merge: true });
    const state = { repo: 'me/pilot', streak: 10, auto: false, hold: null };
    const internals = p.store as unknown as { saveRepo(value: unknown): void };
    internals.saveRepo(state);
    p.telegram.press(await p.heard(/you agreed with me 10 times/), /Merge low-risk work yourself/);
    await p.heard(/by myself\. You can turn that off/);
    expect(p.store.repoState('me/pilot').auto).toBe(true);
    const id = finish(p, 'abc');
    p.store.applyMerge(p.store.merge(id)!, { kind: 'merged', watch: true }, Date.now());
    p.store.applyMerge(p.store.merge(id)!, { kind: 'main_broken', note: 'x' }, Date.now());
    p.telegram.press(await p.heard(/main is broken/), /carry on/);
    await p.heard(/Work in me\/pilot goes on/);
    expect(p.store.repoState('me/pilot')).toMatchObject({ hold: null, auto: false });
  });

  test('corrects, takes over and hands back', async () => {
    const p = await phone();
    const { store, telegram, heard, apply } = p;
    const id = finish(p, 'abc', null);
    telegram.say('/steer 1'); await heard(/Say what should change too/);
    telegram.say('/steer 1 use the existing\nclient'); await heard(/carry on with #1 and your note/);
    expect(store.ticket(id)).toMatchObject({ status: 'build', decisions: [{ answer: 'use the existing\nclient' }] });
    telegram.say('/takeover 1'); await heard(/on its way to you/);
    expect(store.ticket(id).status).toBe('handover');
    apply(id, { kind: 'handed_over', base: 'base', main: 'base' });
    telegram.press(await heard(/yours now[\s\S]*git switch foundry\/ticket-1/), /Hand it back/);
    await heard(/goes through the checks/);
    expect(store.ticket(id).status).toBe('collect');
    apply(id, { kind: 'nothing_new', message: 'No changes yet.' });
    await heard(/yours now\.\n\nNo changes yet/);
    telegram.say('/handback 1');
    await expect.poll(() => store.ticket(id).status).toBe('collect');
  });

  test('sums up the day once, and only when there is something to say', async () => {
    const p = await phone({ merge: true });
    const hour = new Date().getHours();
    writeFileSync(join(p.home, 'config.yml'), `repos: [{ name: me/pilot, remote: /nowhere, publish: branch }]\nupkeep: { summaryHour: ${hour} }\n`);
    await new Promise(resolve => { setTimeout(resolve, 300); });
    expect(p.telegram.sent.some(message => /last 24 hours/.test(message.text))).toBe(false);
    finish(p, 'abc');
    await p.heard(/The last 24 hours[\s\S]*Finished:\n• #1 Add b[\s\S]*waiting for you to merge/);
    await new Promise(resolve => { setTimeout(resolve, 300); });
    expect(p.telegram.sent.filter(message => /last 24 hours/.test(message.text))).toHaveLength(1);
  });
});

describe('running work', () => {
  test('tells about stuck and finished tickets once, even across a restart', async () => {
    const { telegram, store, heard, apply, bot, launch } = await phone();
    const input = { repo: 'me/pilot', title: 'Add b', body: 'Add b.txt', acceptance: ['b.txt exists'] };
    store.addTicket(input, Date.now());
    telegram.say('/show 1');
    telegram.press(await heard(/Waiting for your approval/), /Approve/);
    await heard(/#1 is queued/);
    telegram.say('/show #1'); await heard(/#1 Add b\nQueued/);
    apply(1, { kind: 'block', message: 'Tests \u202efail' });
    const stuck = await heard(/Stuck, and needs you[\s\S]*Tests fail/);
    telegram.press(stuck, /Try again/);
    await expect.poll(() => store.ticket(1).status).toBe('build');
    apply(1, { kind: 'built', sha: 'abc', base: 'base', summary: 'Added it.' });
    apply(1, { kind: 'checks_passed' });
    apply(1, { kind: 'reviewed', review: { by: 'claude', sha: 'abc', summary: 'Sound.', findings: [] } });
    await bot.stop();
    expect(telegram.sent.at(-1)!.text).toMatch(/switched off/);
    apply(1, { kind: 'published', url: '/nowhere#foundry/ticket-1' });
    launch();
    await heard(/Finished, and its checks passed[\s\S]*Added it\.[\s\S]*Claude reviewed it: Sound\.[\s\S]*foundry\/ticket-1/);
    await new Promise(resolve => { setTimeout(resolve, 400); });
    expect(telegram.sent.filter(message => /Finished, and/.test(message.text))).toHaveLength(1);
    started.splice(started.indexOf(bot), 1);
  });

  test('a reviewer that keeps objecting can be overruled, for exactly the work shown', async () => {
    const { telegram, store, heard, apply } = await phone();
    const input = { repo: 'me/pilot', title: 'Add b', body: 'Add b.txt', acceptance: ['b.txt exists'] };
    store.addTicket(input, 1);
    apply(1, { kind: 'approve', hash: approvalHash(input) });
    for (const sha of ['one', 'two', 'three']) {
      apply(1, { kind: 'built', sha, base: 'base', summary: 'Added it.' });
      apply(1, { kind: 'checks_passed' });
      apply(1, { kind: 'reviewed', review: { by: 'claude', sha, summary: 'No.', findings: [{ severity: 'blocking', file: 'b.txt', problem: 'It is empty', suggestion: '' }] } });
    }
    telegram.press(await heard(/still objects after 2 repairs[\s\S]*b\.txt: It is empty/), /Publish it anyway/);
    await heard(/published as it is/);
    expect(store.ticket(1)).toMatchObject({ status: 'publish', candidate: 'three' });
  });

  test('stops, retries, pauses, resumes and reports', async () => {
    const { home, telegram, store, heard } = await phone();
    telegram.say('Friendly URLs for posts'); await heard(/Added as #1/);
    telegram.say('/stop 1'); await heard(/Stopped #1/);
    telegram.say('/pause'); await heard(/^Paused/);
    expect(foundryBoard(home, 1).paused).toBe(true);
    telegram.say('/retry 1'); await heard(/#1 is queued\. Foundry is paused/);
    telegram.say('/status'); await heard(/Paused\. Send \/resume[\s\S]*Queued:\n#1 Friendly URLs for posts: queued/);
    telegram.say('/resume'); await heard(/Carrying on/);
    expect(paused(home)).toBe(false);
    expect(store.ticket(1).status).toBe('refine');
  });

  test('says when an agent needs a new login, and again only after it was fixed', async () => {
    const { telegram, store, heard } = await phone();
    store.blockVendor('codex', UNTIL_ENABLED, 'logged out');
    await heard(/Codex needs a new login/);
    store.unblockVendor('codex');
    await new Promise(resolve => { setTimeout(resolve, 400); });
    store.blockVendor('codex', UNTIL_ENABLED, 'logged out');
    await expect.poll(() => telegram.sent.filter(message => /needs a new login/.test(message.text)).length, { timeout: 10_000 }).toBe(2);
  });

  test('gets through a dropped connection, and leaves no token in the log', async () => {
    const { home, telegram, heard, logs } = await phone();
    telegram.failures = { getUpdates: [0, 409, 409, 409, 409, 409, 409] };
    telegram.say('/status');
    await expect.poll(() => foundryBoard(home, 1).phone.problem, { timeout: 40_000 }).toMatch(/Another program is using this bot/);
    await heard(/Foundry is running/);
    await expect.poll(() => foundryBoard(home, 1).phone.problem, { timeout: 20_000 }).toBeNull();
    expect(logs.join()).toContain('phone trouble');
    expect(logs.join()).not.toContain('a'.repeat(35));
  });

  test('a paused dispatcher starts nothing until it is resumed', async () => {
    const w = world();
    const { id } = w.add();
    (w.dispatcher as unknown as { deps: { paused?: () => boolean } }).deps.paused = () => true;
    await w.settle();
    expect(w.store.runs(id)).toEqual([]);
    (w.dispatcher as unknown as { deps: { paused?: () => boolean } }).deps.paused = () => false;
    await w.settle();
    expect(w.store.ticket(id).status).toBe('done');
  });

  test('the tab can pause, resume and disconnect', async () => {
    const { home } = await phone();
    const audits: string[] = [];
    const routes = foundryRoutes(kind => { audits.push(kind); }, home);
    const post = (path: string): unknown => routes.find(route => route.method === 'POST' && route.pattern.test(path))!.handler({ params: [], body: undefined, req: undefined as never, res: undefined as never });
    await post('/api/foundry/pause'); expect(paused(home)).toBe(true);
    await post('/api/foundry/resume'); expect(paused(home)).toBe(false);
    await post('/api/foundry/phone/disconnect');
    expect(existsSync(join(home, 'secrets', 'telegram.json'))).toBe(false);
    expect(audits).toEqual(['foundry_pause', 'foundry_resume', 'foundry_phone_disconnect']);
  });
});

test('text an agent hid from the reader is removed before anyone approves it', () => {
  const hidden = [...'delete it'].map(letter => String.fromCodePoint(0xe0000 + letter.codePointAt(0)!)).join('');
  expect(visible(`Add a\u200b helper${hidden}\u202e.\n\tDone 👍 é`)).toBe('Add a helper.\n\tDone 👍 é');
  const read = REFINE_OUTPUT.read({ status: 'plan', questions: [], spec: `Short${hidden}`, outOfScope: [], tickets: [{ title: 'Add a helper', body: `In src${hidden}`, acceptance: [`Works${hidden}`], after: null, difficulty: 'hard' }], lesson: '' });
  expect(read).toMatchObject({ kind: 'ok', output: { spec: 'Short', tickets: [{ body: 'In src', acceptance: ['Works'] }] } });
  expect(clip('👍👍👍', 2)).toBe('👍…');
  expect(splitText('👍'.repeat(5), 5).join('')).toBe('👍'.repeat(5));
  expect(splitText('👍'.repeat(5), 5).every(part => part.length % 2 === 0)).toBe(true);
});

test('long text is split at line ends and nothing is lost', () => {
  const text = Array.from({ length: 900 }, (_, index) => `line ${index}`).join('\n');
  const parts = splitText(text);
  expect(parts.length).toBeGreaterThan(1);
  expect(parts.every(part => part.length <= 4_000)).toBe(true);
  expect(parts.join('\n')).toBe(text);
  expect(splitText('x'.repeat(9_000)).join('')).toHaveLength(9_000);
});
