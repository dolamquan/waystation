import { z } from 'zod';

/** The few Telegram bot calls Foundry needs. It only ever connects outward, so nothing on this machine is opened up. */

const API = 'https://api.telegram.org';
const SEND_TIMEOUT_MS = 15_000;
/** How long Telegram holds a request open while there is nothing new. */
const POLL_SECONDS = 25;
const POLL_TIMEOUT_MS = 40_000;
/** Telegram refuses messages over 4096 characters. */
const MAX_MESSAGE = 4_000;
const MAX_TRIES = 3;
/** Telegram asks for short waits when several messages go out at once. A longer one is the caller's problem. */
const MAX_WAIT_MS = 30_000;

const userSchema = z.object({ id: z.number(), first_name: z.string().default('') });
const messageSchema = z.object({
  message_id: z.number(), chat: z.object({ id: z.number(), type: z.string() }), from: userSchema.optional(), text: z.string().optional(),
  reply_to_message: z.object({ message_id: z.number() }).optional(),
});
const updateSchema = z.object({
  update_id: z.number(),
  // One odd update must not stop the ones after it.
  message: messageSchema.optional().catch(undefined),
  callback_query: z.object({ id: z.string(), from: userSchema, data: z.string(), message: messageSchema.omit({ from: true }) }).optional().catch(undefined),
});
const replySchema = z.object({
  ok: z.boolean(), result: z.unknown().optional(), description: z.string().optional(), error_code: z.number().optional(),
  parameters: z.object({ retry_after: z.number().optional() }).optional(),
});

export type Update = z.infer<typeof updateSchema>;
export type Send = typeof fetch;
export type Button = { readonly label: string; readonly data: string } | { readonly label: string; readonly url: string };
export interface Outgoing {
  readonly text: string;
  readonly buttons?: readonly Button[];
  /** Opens the keyboard with this message quoted, so the reply can be matched to it. */
  readonly asksForReply?: boolean;
}

export class TelegramError extends Error {
  /** Telegram's error code, or 0 when it could not be reached. */
  readonly code: number;
  readonly retryAfterMs: number;

  constructor(message: string, code: number, retryAfterMs = 0) {
    super(message);
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Splits at line ends where it can, so long plans stay readable. */
export function splitText(text: string, size = MAX_MESSAGE): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > size) {
    const line = rest.lastIndexOf('\n', size);
    // Not between the two halves of an emoji.
    const cut = /[\ud800-\udbff]/.test(rest[size - 1]!) ? size - 1 : size;
    const end = line > size / 2 ? line : cut;
    parts.push(rest.slice(0, end));
    rest = rest.slice(end).replace(/^\n+/, '');
  }
  return [...parts, rest].filter(part => part.trim());
}

export class Telegram {
  private readonly token: string;
  private readonly send: Send;
  private readonly stopping: AbortSignal | undefined;

  /** Once `stopping` fires, nothing more is sent. */
  constructor(token: string, send: Send = fetch, stopping?: AbortSignal) {
    this.token = token;
    this.send = send;
    this.stopping = stopping;
  }

  private async call<S extends z.ZodType>(method: string, body: Record<string, unknown>, result: S, timeoutMs = SEND_TIMEOUT_MS): Promise<z.output<S>> {
    let reply: z.output<typeof replySchema>;
    const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(this.stopping ? [this.stopping] : [])]);
    try {
      const response = await this.send(`${API}/bot${this.token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
      reply = replySchema.parse(await response.json());
    } catch {
      // The original error is dropped on purpose: it can hold the address, and the address holds the token.
      throw new TelegramError('Telegram could not be reached.', 0);
    }
    if (!reply.ok) throw new TelegramError(`Telegram: ${reply.description ?? 'request refused'}`, reply.error_code ?? 0, (reply.parameters?.retry_after ?? 0) * 1_000);
    const parsed = result.safeParse(reply.result);
    if (!parsed.success) throw new TelegramError(`Telegram answered ${method} in an unexpected way.`, 0);
    return parsed.data;
  }

  async botName(): Promise<string> {
    return (await this.call('getMe', {}, z.object({ username: z.string() }))).username;
  }

  /** True when another service receives this bot's messages. */
  async usedElsewhere(): Promise<boolean> {
    return (await this.call('getWebhookInfo', {}, z.object({ url: z.string() }))).url !== '';
  }

  async updates(offset: number): Promise<Update[]> {
    return this.call('getUpdates', { offset, timeout: POLL_SECONDS, allowed_updates: ['message', 'callback_query'] }, z.array(updateSchema), POLL_TIMEOUT_MS);
  }

  /** Sends plain text: agents write some of it, and formatting would let them disguise it. Long text takes several messages; returns all their numbers. */
  async message(chat: number, { text, buttons, asksForReply }: Outgoing): Promise<number[]> {
    const parts = splitText(text);
    const ids: number[] = [];
    for (const [index, part] of parts.entries()) {
      const last = index === parts.length - 1;
      const markup = last && buttons?.length ? { inline_keyboard: buttons.map(button => [{ text: button.label, ...('url' in button ? { url: button.url } : { callback_data: button.data }) }]) }
        : last && asksForReply ? { force_reply: true } : undefined;
      ids.push(await this.part({ chat_id: chat, text: part, link_preview_options: { is_disabled: true }, reply_markup: markup }));
    }
    return ids;
  }

  /** Waits when Telegram says it is too much at once, so a long plan is not started over halfway. */
  private async part(body: Record<string, unknown>): Promise<number> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return (await this.call('sendMessage', body, z.object({ message_id: z.number() }))).message_id;
      } catch (error) {
        const wait = error instanceof TelegramError ? error.retryAfterMs : 0;
        if (!wait || wait > MAX_WAIT_MS || attempt === MAX_TRIES || this.stopping?.aborted) throw error;
        await new Promise(resolve => { setTimeout(resolve, wait); });
      }
    }
  }

  async acknowledge(queryId: string): Promise<void> { await this.call('answerCallbackQuery', { callback_query_id: queryId }, z.unknown()); }

  async removeButtons(chat: number, message: number): Promise<void> {
    await this.call('editMessageReplyMarkup', { chat_id: chat, message_id: message, reply_markup: { inline_keyboard: [] } }, z.unknown());
  }

  async setCommands(commands: readonly (readonly [string, string])[]): Promise<void> {
    await this.call('setMyCommands', { commands: commands.map(([command, description]) => ({ command, description })) }, z.unknown());
  }
}
