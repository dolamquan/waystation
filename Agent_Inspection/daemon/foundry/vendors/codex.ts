import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { codexRateLimits } from '../../usage/planLimits.ts';
import type { PlanLimit } from '../../usage/windowTypes.ts';
import { secretsDir } from '../config.ts';
import { BUILD_OUTPUT, BUILD_OUTPUT_JSON_SCHEMA, classifyError, parseLine, type AgentCommand, type AgentOutcome, type BuildOutput, type HomeFile, type Json, type OutputParser, type OutputSpec, type Vendor } from './types.ts';

const AUTH_FILE = '.codex/auth.json';
const SCHEMA_FILE = '.codex/output-schema.json';
const HOME = '/home/agent';
/** Marks the one line the wrapper below adds. */
export const USAGE_MARK = 'foundry-usage ';
/**
 * Codex writes how much of the plan is used only to its session file, so that line is printed after the run. Code the agent ran
 * could have written the file too, which is why the line is marked and read for nothing but usage.
 */
const WITH_USAGE = `"$@"; code=$?; echo; timeout 20 find "$HOME/.codex/sessions" -type f -name "*.jsonl" -exec grep -h '"rate_limits":{' {} + 2>/dev/null | tail -n 1 | sed 's/^/${USAGE_MARK}/'; exit $code`;

export const codexHomeDir = (home: string): string => join(secretsDir(home), 'codex');
const authPath = (home: string): string => join(codexHomeDir(home), 'auth.json');

const authSchema = z.looseObject({
  auth_mode: z.literal('chatgpt').optional(),
  tokens: z.looseObject({
    access_token: z.string().min(1), refresh_token: z.string().min(1), account_id: z.string().min(1), id_token: z.string().optional(),
  }),
  last_refresh: z.string().optional(),
});

function parseAuth(text: string): z.infer<typeof authSchema> | undefined {
  try {
    return authSchema.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

function readAuth(home: string): string | undefined {
  try {
    return readFileSync(authPath(home), 'utf8');
  } catch {
    return undefined;
  }
}

const CLOCK_SLACK_MS = 5 * 60_000;

/**
 * The saved login with newer tokens from a run, or undefined to keep it as it is. Only the token fields are taken:
 * the file comes from a container, and an added API key would send later work to someone else's account.
 */
export function renewedLogin(saved: string, returned: string, now: number): string | undefined {
  const [current, next] = [parseAuth(saved), parseAuth(returned)];
  if (!current || !next?.last_refresh || next.tokens.account_id !== current.tokens.account_id) return undefined;
  const renewedAt = Date.parse(next.last_refresh);
  const savedAt = current.last_refresh ? Date.parse(current.last_refresh) : 0;
  if (!(renewedAt > savedAt) || renewedAt > now + CLOCK_SLACK_MS) return undefined;
  const { access_token, refresh_token, id_token } = next.tokens;
  const tokens = { ...current.tokens, access_token, refresh_token, ...(id_token ? { id_token } : {}) };
  return JSON.stringify({ ...current, tokens, last_refresh: next.last_refresh }, null, 2);
}

const UNIT_MS = { day: 86_400_000, hour: 3_600_000, minute: 60_000 } as const;

/** Reads "try again in 2 hours 5 minutes". Other wordings give null, and the caller uses a default wait. */
export function resetFrom(message: string, now: number): number | null {
  const wait = /try again in (.*)/i.exec(message)?.[1];
  if (!wait) return null;
  const total = [...wait.matchAll(/(\d+)\s*(day|hour|minute)s?/gi)]
    .reduce((sum, [, count, unit]) => sum + Number(count) * UNIT_MS[unit!.toLowerCase() as keyof typeof UNIT_MS], 0);
  return total ? now + total : null;
}

export class CodexParser<T = BuildOutput> implements OutputParser<T> {
  private readonly spec: OutputSpec<T>;
  private reply: string | undefined;
  private error: string | undefined;
  private completed = false;
  private seen: readonly PlanLimit[] = [];

  constructor(spec: OutputSpec<T> = BUILD_OUTPUT as unknown as OutputSpec<T>) { this.spec = spec; }

  line(raw: string): void {
    if (raw.startsWith(USAGE_MARK)) {
      this.seen = codexRateLimits(parseLine(raw.slice(USAGE_MARK.length)))?.limits ?? this.seen;
      return;
    }
    const event = parseLine(raw);
    if (!event) return;
    const item = event.item as Json | undefined;
    if (event.type === 'item.completed' && item?.type === 'agent_message' && typeof item.text === 'string') this.reply = item.text;
    if (event.type === 'turn.completed') this.completed = true;
    if (event.type === 'error') this.error = String(event.message ?? 'codex reported an error');
    if (event.type === 'turn.failed') {
      this.completed = false;
      this.error = String((event.error as Json | undefined)?.message ?? this.error ?? 'the codex turn failed');
    }
  }

  limits(): readonly PlanLimit[] { return this.seen; }

  finish(exit: { readonly code: number; readonly stderr: string }, now: number): AgentOutcome<T> {
    // Codex also emits "error" for connection retries that later succeed, so a completed turn wins.
    if (!this.completed || exit.code !== 0) {
      const message = this.error ?? (exit.stderr.trim() || `codex exited ${exit.code} without finishing.`);
      return classifyError(message, resetFrom(message, now));
    }
    return this.spec.read(parseLine(this.reply ?? ''));
  }
}

/** Codex on the owner's ChatGPT plan. The login is renewed during runs, so it must be used by one run at a time. */
export class CodexVendor implements Vendor {
  readonly name = 'codex';
  private readonly home: string;

  constructor(home: string) { this.home = home; }

  configured(): boolean { return parseAuth(readAuth(this.home) ?? '') !== undefined; }

  command(model: string | undefined, jsonSchema = BUILD_OUTPUT_JSON_SCHEMA): AgentCommand {
    return {
      args: [
        'sh', '-c', WITH_USAGE, 'sh', 'codex', 'exec', '--json', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
        // The container is the boundary; Codex's own sandbox cannot nest inside it.
        '--dangerously-bypass-approvals-and-sandbox', '--output-schema', `${HOME}/${SCHEMA_FILE}`,
        ...(model ? ['-m', model] : []), '-',
      ],
      env: {},
      files: [{ path: AUTH_FILE, content: readAuth(this.home) ?? '' }, { path: SCHEMA_FILE, content: jsonSchema }],
      keep: [AUTH_FILE],
    };
  }

  parser<T = BuildOutput>(spec?: OutputSpec<T>): OutputParser<T> { return new CodexParser(spec); }

  absorb(files: readonly HomeFile[]): void {
    const content = files.find(file => file.path === AUTH_FILE)?.content;
    const saved = readAuth(this.home);
    const renewed = content && saved ? renewedLogin(saved, content, Date.now()) : undefined;
    if (!renewed) return;
    const path = authPath(this.home);
    writeFileSync(`${path}.new`, renewed, { mode: 0o600 });
    renameSync(`${path}.new`, path);
  }
}
