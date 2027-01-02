import { z } from 'zod';
import { repoRulesSchema } from '../config.ts';

/** What the center and its helper computers say to each other. Helpers always call; the center only answers. */

/** Where the remote gateway lets helpers in. Everything below it needs a helper's own key or a one-time code. */
export const HELPER_PATH = '/foundry-helper/';
export const JOB_HEADER = 'x-foundry-job';
export const SEQ_HEADER = 'x-foundry-seq';
export const MAX_RESULT_BYTES = 32 * 1024 * 1024;
export const MAX_BEAT_BYTES = 8 * 1024 * 1024;
const LENGTH_BYTES = 4;
const MAX_TEXT = 2 * 1024 * 1024;

/** The computer doing a job went away or could not do it. Says nothing about the ticket, so it must not count against it. */
export class HelperLost extends Error {}
export class WireError extends Error {}

/** A small JSON part followed by raw bytes, so a repo does not have to travel as text. */
export function frame(meta: unknown, payload: Buffer = Buffer.alloc(0)): Buffer {
  const json = Buffer.from(JSON.stringify(meta));
  const length = Buffer.alloc(LENGTH_BYTES);
  length.writeUInt32BE(json.length);
  return Buffer.concat([length, json, payload]);
}

export function unframe<S extends z.ZodType>(schema: S, data: Buffer): { meta: z.output<S>; payload: Buffer } {
  const end = data.length < LENGTH_BYTES ? Infinity : LENGTH_BYTES + data.readUInt32BE(0);
  if (end > data.length) throw new WireError('The message is incomplete.');
  let raw: unknown;
  try {
    raw = JSON.parse(data.subarray(LENGTH_BYTES, end).toString());
  } catch {
    throw new WireError('The message is not readable.');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new WireError('The message has an unexpected form. Both computers need the same version of Waystation.');
  return { meta: parsed.data, payload: data.subarray(end) };
}

// The helper hands these to Docker, so nothing in them may reach further than the container.
const runId = z.string().regex(/^run\d{1,12}$/);
const minutes = z.number().int().positive().max(4 * 60 * 60_000);
const homePath = z.string().regex(/^[\w.-]+(?:\/[\w.-]+)*$/).refine(path => !path.split('/').includes('..'));
/** Docker's own client reads variables such as DOCKER_HOST, so only the agents' are let through. */
const agentVariable = z.string().regex(/^(?:CLAUDE|ANTHROPIC|CODEX|DISABLE)_[A-Z0-9_]+$/);

export const jobSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('check'), id: z.uuid(), runId, rules: repoRulesSchema, timeoutMs: minutes }),
  z.strictObject({
    kind: z.literal('agent'), id: z.uuid(), runId, timeoutMs: minutes, start: z.string().regex(/^[0-9a-f]{40,64}$/), prompt: z.string().max(MAX_TEXT),
    command: z.strictObject({
      args: z.array(z.string().max(MAX_TEXT)).min(1).max(100), env: z.record(agentVariable, z.string().max(20_000)),
      files: z.array(z.strictObject({ path: homePath, content: z.string().max(MAX_TEXT) })).max(20),
    }),
  }),
]);
export type HelperJob = z.infer<typeof jobSchema>;

export const resultSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('check'), results: z.array(z.strictObject({ name: z.string().max(200), ok: z.boolean(), output: z.string().max(MAX_TEXT) })).min(1).max(21) }),
  z.strictObject({ kind: z.literal('agent'), code: z.number().int(), stderr: z.string().max(MAX_TEXT), timedOut: z.boolean() }),
  z.strictObject({ kind: z.literal('failed'), message: z.string().max(4_000) }),
]);
export type HelperResult = z.infer<typeof resultSchema>;

export const statusSchema = z.strictObject({ state: z.enum(['free', 'busy', 'resting']), why: z.string().max(300) });
export type HelperStatus = z.infer<typeof statusSchema>;

export const pairSchema = z.strictObject({ code: z.string().max(40), name: z.string().max(200) });
export const pairedSchema = z.object({ token: z.string().min(20).max(200) });
/** What a helper hears back while it works. `wrap` ends an agent early but keeps its work. */
export const beatSchema = z.object({ next: z.enum(['go', 'wrap']) });
