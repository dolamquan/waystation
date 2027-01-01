import { z } from 'zod';
import { visibleValue } from '../text.ts';
import type { PlanLimit } from '../../usage/windowTypes.ts';
import type { VendorName } from '../config.ts';

export const buildOutputSchema = z.strictObject({
  status: z.enum(['done', 'needs_decision']),
  summary: z.string(),
  question: z.strictObject({ text: z.string().min(1), options: z.array(z.string()), recommendation: z.string() }).nullable(),
  lesson: z.string(),
});
export type BuildOutput = z.infer<typeof buildOutputSchema>;

const { $schema: _dialect, ...jsonSchema } = z.toJSONSchema(buildOutputSchema);
/** The same shape for the agent CLIs, which use it to constrain the final reply. */
export const BUILD_OUTPUT_JSON_SCHEMA = JSON.stringify(jsonSchema);

export type AgentOutcome<T = BuildOutput> =
  | { readonly kind: 'ok'; readonly output: T }
  | { readonly kind: 'limit'; readonly until: number | null; readonly message: string }
  | { readonly kind: 'auth'; readonly message: string }
  | { readonly kind: 'error'; readonly message: string };

/** The shape a role's final reply must have. */
export interface OutputSpec<T> { readonly jsonSchema: string; readonly read: (value: unknown) => AgentOutcome<T> }

export interface HomeFile { readonly path: string; readonly content: string }

export interface AgentCommand {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** Files placed in the agent's throwaway home folder. */
  readonly files: readonly HomeFile[];
  /** Files to read back afterwards, because the CLI may have renewed them. */
  readonly keep: readonly string[];
}

export interface OutputParser<T = BuildOutput> {
  line(raw: string): void;
  finish(exit: { readonly code: number; readonly stderr: string }, now: number): AgentOutcome<T>;
  /** The vendor's latest word on how much of the plan is used. */
  limits(): readonly PlanLimit[];
}

export interface Vendor {
  readonly name: VendorName;
  configured(): boolean;
  command(model: string | undefined, jsonSchema?: string): AgentCommand;
  parser<T = BuildOutput>(spec?: OutputSpec<T>): OutputParser<T>;
  /** Saves a login the CLI renewed. Ignores anything that is not a valid login for the same account. */
  absorb(files: readonly HomeFile[]): void;
}

export type Json = Record<string, unknown>;

export function parseLine(raw: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
  } catch {
    return undefined;
  }
}

export function readOutput(value: unknown): AgentOutcome {
  const parsed = buildOutputSchema.safeParse(visibleValue(value));
  if (!parsed.success) return { kind: 'error', message: 'The agent did not return its result in the expected form.' };
  if (parsed.data.status === 'needs_decision' && !parsed.data.question) return { kind: 'error', message: 'The agent asked for a decision without a question.' };
  return { kind: 'ok', output: parsed.data };
}

export const BUILD_OUTPUT: OutputSpec<BuildOutput> = { jsonSchema: BUILD_OUTPUT_JSON_SCHEMA, read: readOutput };

const LIMIT = /usage limit|rate.?limit|too many requests|\b429\b|hit your .*limit|limit reached|quota exceeded/i;
const AUTH = /\b401\b|unauthorized|authentication|not logged in|please run \/login|log ?in again|token (?:has )?expired|invalid.*(?:token|api key)|refresh token/i;

/** Sorts an error the CLI itself reported (never the agent's own words). */
export function classifyError(message: string, until: number | null): Exclude<AgentOutcome, { kind: 'ok' }> {
  if (LIMIT.test(message)) return { kind: 'limit', until, message };
  if (AUTH.test(message)) return { kind: 'auth', message };
  return { kind: 'error', message };
}
