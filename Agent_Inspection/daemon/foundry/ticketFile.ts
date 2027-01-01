import { parse } from 'yaml';
import { z } from 'zod';
import type { Difficulty, TicketInput } from './pipeline.ts';

export const ticketTextSchema = z.strictObject({
  title: z.string().trim().min(3).max(120).regex(/^[^\r\n]*$/, 'must be one line'),
  body: z.string().trim().min(1).max(20_000),
  acceptance: z.array(z.string().trim().min(1).max(500)).min(1).max(30),
});
const ticketSchema = ticketTextSchema.extend({ repo: z.string().min(1), difficulty: z.enum(['simple', 'normal', 'hard']).nullish().transform(value => value ?? null) });
export type ParsedTicket = TicketInput & { readonly difficulty: Difficulty };

export class TicketFileError extends Error {}

export function parseTicket(raw: unknown, source: string): ParsedTicket {
  const result = ticketSchema.safeParse(raw);
  if (!result.success) throw new TicketFileError(`${source}: ${z.prettifyError(result.error)}`);
  return result.data;
}

export function parseTicketFile(text: string, source: string): ParsedTicket {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    throw new TicketFileError(`${source} is not valid YAML: ${error instanceof Error ? error.message : String(error)}`);
  }
  return parseTicket(raw, source);
}
