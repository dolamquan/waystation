import { WebSocket } from 'ws';
import { LibraryInputError } from '../library/types.ts';
import { settleRun } from '../automation/agentInvoke.ts';
import type { AgentTrigger } from '../../shared/agentPlatform.ts';
import type { AgentRun } from '../../shared/agentRuns.ts';

/**
 * Lets people message a deployed agent from Telegram or Slack. Both connect outward from this machine (Telegram long
 * polling, Slack Socket Mode), so no public URL is needed. Only allow-listed chats reach the agent; each chat keeps
 * its own persistent conversation. Credentials are resolved here and never leave the daemon.
 */

export const RECONCILE_MS = 5_000;
const REPLY_WAIT_SECONDS = 30 * 60;
const RETRY_MS = 30_000;
const SEND_TIMEOUT_MS = 15_000;
const MAX_BACKOFF_MS = 60_000;
const TELEGRAM_LIMIT = 4000;
const SLACK_LIMIT = 3900;
const SEEN_EVENTS = 200;

export interface ChatPlatform {
  enabledTriggers(kinds: readonly ['telegram', 'slack']): { trigger: AgentTrigger; project: string }[];
  chatCredentials(trigger: AgentTrigger): Record<string, string> | undefined;
  chatMessage(triggerId: string, chatKey: string, input: string): AgentRun;
  triggerFailed(id: string, message: string): void;
}
export interface ChatDeps {
  readonly platform: ChatPlatform;
  readonly getRun: (id: string) => AgentRun;
  readonly send?: typeof fetch;
  readonly socket?: (url: string) => WebSocket;
  readonly pollMs?: number;
}
interface Bridge { stop(): void }
type Reply = (text: string) => Promise<void>;

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const chunks = (text: string, size: number): string[] => { const out: string[] = []; for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size)); return out.length ? out : ['']; };
/** Keeps a bot token out of any error message shown in the UI. */
const scrub = (message: string, secrets: readonly string[]): string => secrets.reduce((text, secret) => secret ? text.split(secret).join('[token]') : text, message);
const failure = (error: unknown): string => error instanceof Error ? error.message : 'Unknown error.';

/** Runs one message through the agent and replies with its answer, an approval notice, or the failure. */
export async function answer(deps: ChatDeps, trigger: AgentTrigger, chatKey: string, text: string, reply: Reply): Promise<void> {
  let run: AgentRun;
  try { run = deps.platform.chatMessage(trigger.id, chatKey, text); }
  catch (error) { await reply(error instanceof LibraryInputError ? error.message : 'Waystation could not start the agent.'); return; }
  let final = await settleRun(deps.getRun, run.id, REPLY_WAIT_SECONDS, false, deps.pollMs);
  if (final.status === 'waiting_approval') {
    await reply(`Waiting for approval in Waystation: ${final.pending?.title ?? 'an action needs review'}.`);
    final = await settleRun(deps.getRun, run.id, REPLY_WAIT_SECONDS, true, deps.pollMs);
  }
  if (final.status === 'succeeded') await reply(final.output?.trim() || '(The agent finished without a reply.)');
  else if (final.status === 'failed' || final.status === 'interrupted') await reply(`The agent run ${final.status}: ${final.error ?? 'see Agent activity in Waystation.'}`);
  else if (final.status === 'cancelled') await reply('The agent run was cancelled.');
  else await reply('Still working after 30 minutes. Check Agent activity in Waystation for the result.');
}

/** Each refused sender is told once per bridge how to get access; later messages from them are ignored. */
class RefusalNotices {
  private readonly told = new Set<string>();
  first(sender: string): boolean { if (this.told.has(sender)) return false; this.told.add(sender); return true; }
}

type TelegramResponse = { ok: boolean; result?: unknown; description?: string };

class TelegramBridge implements Bridge {
  private stopped = false;
  private offset?: number;
  private readonly abort = new AbortController();
  private readonly refused = new RefusalNotices();
  private readonly api: string;

  constructor(private readonly trigger: AgentTrigger, private readonly token: string, private readonly deps: ChatDeps) {
    this.api = `https://api.telegram.org/bot${token}`;
    void this.loop();
  }

  /** Stops polling. Replies already being prepared still go out: sends use their own timeout, not this signal. */
  stop(): void { this.stopped = true; this.abort.abort(); }

  private async call(method: string, body: Record<string, unknown>, signal: AbortSignal): Promise<TelegramResponse> {
    const response = await (this.deps.send ?? fetch)(`${this.api}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
    return await response.json() as TelegramResponse;
  }

  /** Telegram keeps undelivered messages for 24 hours: skip that backlog so old messages never run as new tasks. */
  private async skipBacklog(): Promise<void> {
    const body = await this.call('getUpdates', { offset: -1, timeout: 0 }, this.abort.signal);
    if (!body.ok) throw new Error(`Telegram: ${body.description ?? 'request refused'}`);
    const last = (body.result as { update_id: number }[] | undefined)?.at(-1)?.update_id;
    this.offset = last === undefined ? 0 : last + 1;
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      try {
        if (this.offset === undefined) { await this.skipBacklog(); continue; }
        const body = await this.call('getUpdates', { offset: this.offset, timeout: 25, allowed_updates: ['message'] }, this.abort.signal);
        if (!body.ok) throw new Error(`Telegram: ${body.description ?? 'request refused'}`);
        for (const update of (body.result ?? []) as { update_id: number; message?: { chat: { id: number }; text?: string } }[]) {
          this.offset = update.update_id + 1;
          if (update.message?.text) this.receive(String(update.message.chat.id), update.message.text);
        }
      } catch (error) {
        if (this.stopped) return;
        this.deps.platform.triggerFailed(this.trigger.id, scrub(failure(error), [this.token]));
        await sleep(RETRY_MS);
      }
    }
  }

  private receive(chat: string, text: string): void {
    const reply: Reply = async message => { for (const part of chunks(message, TELEGRAM_LIMIT)) await this.call('sendMessage', { chat_id: chat, text: part }, AbortSignal.timeout(SEND_TIMEOUT_MS)).catch(() => undefined); };
    if (!(this.trigger.allowFrom ?? []).includes(chat)) {
      if (this.refused.first(chat)) void reply(`This bot is not set up for this chat. Its owner can allow chat id ${chat} in Waystation.`);
      return;
    }
    if (text.trim() === '/start') { void reply(`Connected to "${this.trigger.name}". Send a task or question.`); return; }
    void answer(this.deps, this.trigger, chat, text, reply);
  }
}

interface SlackEvent { type?: string; subtype?: string; bot_id?: string; channel?: string; channel_type?: string; user?: string; text?: string; ts?: string; thread_ts?: string }

class SlackBridge implements Bridge {
  private stopped = false;
  private socket?: WebSocket;
  private retry?: ReturnType<typeof setTimeout>;
  private failures = 0;
  private readonly seen: string[] = [];
  private readonly refused = new RefusalNotices();

  constructor(private readonly trigger: AgentTrigger, private readonly credentials: Record<string, string>, private readonly deps: ChatDeps) { void this.connect(); }

  stop(): void { this.stopped = true; if (this.retry) clearTimeout(this.retry); this.socket?.close(); }

  private async api(method: string, token: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await (this.deps.send ?? fetch)(`https://slack.com/api/${method}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(body ?? {}), signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
    return await response.json() as Record<string, unknown>;
  }

  /** Exponential backoff (1s, 2s, 4s … 60s), reset once Slack says hello on a new connection. */
  private reconnect(): void {
    if (this.stopped || this.retry) return;
    const delay = Math.min(1000 * 2 ** this.failures, MAX_BACKOFF_MS);
    this.failures += 1;
    this.retry = setTimeout(() => { this.retry = undefined; void this.connect(); }, delay);
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    try {
      const opened = await this.api('apps.connections.open', this.credentials.appToken);
      if (opened.ok !== true || typeof opened.url !== 'string') throw new Error(`Slack: ${String(opened.error ?? 'could not open a Socket Mode connection')}`);
      const socket = (this.deps.socket ?? (url => new WebSocket(url)))(opened.url);
      this.socket = socket;
      socket.on('message', data => this.envelope(String(data)));
      socket.on('close', () => this.reconnect());
      socket.on('error', error => this.deps.platform.triggerFailed(this.trigger.id, scrub(`Slack connection: ${error.message}`, Object.values(this.credentials))));
    } catch (error) {
      this.deps.platform.triggerFailed(this.trigger.id, scrub(failure(error), Object.values(this.credentials)));
      this.failures = Math.max(this.failures, Math.log2(RETRY_MS / 1000));
      this.reconnect();
    }
  }

  private envelope(raw: string): void {
    let message: { envelope_id?: string; type?: string; payload?: { event_id?: string; event?: SlackEvent } };
    try { message = JSON.parse(raw); } catch { return; }
    if (message.envelope_id) this.socket?.send(JSON.stringify({ envelope_id: message.envelope_id }));
    if (message.type === 'hello') { this.failures = 0; return; }
    if (message.type === 'disconnect') { this.socket?.close(); return; }
    if (message.type !== 'events_api' || !message.payload?.event) return;
    const id = message.payload.event_id;
    if (id) { if (this.seen.includes(id)) return; this.seen.push(id); if (this.seen.length > SEEN_EVENTS) this.seen.shift(); }
    this.receive(message.payload.event);
  }

  private receive(event: SlackEvent): void {
    if (event.bot_id || event.subtype || !event.channel || !event.ts) return;
    const direct = event.type === 'message' && event.channel_type === 'im';
    if (!direct && event.type !== 'app_mention') return;
    const text = (event.text ?? '').replace(/<@[A-Z0-9]+>/g, '').trim();
    if (!text) return;
    const thread = event.thread_ts ?? event.ts;
    const channel = event.channel;
    const reply: Reply = async message => {
      for (const part of chunks(message, SLACK_LIMIT)) await this.api('chat.postMessage', this.credentials.botToken, { channel, text: part, ...(direct ? {} : { thread_ts: thread }) }).catch(() => undefined);
    };
    const allowed = this.trigger.allowFrom ?? [];
    if (!allowed.includes(channel) && !(event.user && allowed.includes(event.user))) {
      if (this.refused.first(`${channel}:${event.user ?? ''}`)) void reply(`This bot is not set up for this conversation. Its owner can allow channel ${channel}${event.user ? ` or user ${event.user}` : ''} in Waystation.`);
      return;
    }
    void answer(this.deps, this.trigger, direct ? channel : `${channel}:${thread}`, text, reply);
  }
}

/** Keeps one live bridge per enabled, connected chat trigger, restarting it when its settings or credentials change. */
export class ChatBridges {
  private timer?: ReturnType<typeof setInterval>;
  private readonly live = new Map<string, { signature: string; bridge: Bridge }>();

  constructor(private readonly deps: ChatDeps) {}

  start(): void {
    if (this.timer) return;
    this.reconcile();
    this.timer = setInterval(() => this.reconcile(), RECONCILE_MS);
    this.timer.unref();
  }

  shutdown(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const { bridge } of this.live.values()) bridge.stop();
    this.live.clear();
  }

  reconcile(): void {
    const wanted = new Map<string, { trigger: AgentTrigger; credentials: Record<string, string>; signature: string }>();
    for (const { trigger } of this.deps.platform.enabledTriggers(['telegram', 'slack'])) {
      const credentials = this.deps.platform.chatCredentials(trigger);
      if (!credentials) continue;
      wanted.set(trigger.id, { trigger, credentials, signature: JSON.stringify([trigger.kind, trigger.name, trigger.allowFrom, trigger.deploymentId, trigger.follow, credentials]) });
    }
    for (const [id, current] of this.live) {
      if (wanted.get(id)?.signature === current.signature) continue;
      current.bridge.stop();
      this.live.delete(id);
    }
    for (const [id, next] of wanted) {
      if (this.live.has(id)) continue;
      const bridge = next.trigger.kind === 'telegram' ? new TelegramBridge(next.trigger, next.credentials.token, this.deps) : new SlackBridge(next.trigger, next.credentials, this.deps);
      this.live.set(id, { signature: next.signature, bridge });
    }
  }

  /** Trigger ids with a running bridge (for tests and status). */
  running(): string[] { return [...this.live.keys()]; }
}
