import { parse } from 'yaml';
import { z } from 'zod';
import type { TicketInput } from './pipeline.ts';

export const ticketTextSchema = z.strictObject({
  title: z.string().trim().min(3).max(120).regex(/^[^\r\n]*$/, 'must be one line'),
  body: z.string().trim().min(1).max(20_000),
  acceptance: z.array(z.string().trim().min(1).max(500)).min(1).max(30),
});
const ticketSchema = ticketTextSchema.extend({ repo: z.string().min(1) });

export class TicketFileError extends Error {}

export function parseTicket(raw: unknown, source: string): TicketInput {
  const result = ticketSchema.safeParse(raw);
  if (!result.success) throw new TicketFileError(`${source}: ${z.prettifyError(result.error)}`);
  return result.data;
}

export function parseTicketFile(text: string, source: string): TicketInput {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    throw new TicketFileError(`${source} is not valid YAML: ${error instanceof Error ? error.message : String(error)}`);
  }
  return parseTicket(raw, source);
}
