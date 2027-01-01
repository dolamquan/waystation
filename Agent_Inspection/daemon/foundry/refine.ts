import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { repoConfig } from './config.ts';
import { lessonFrom, lessonSection, type Lesson } from './lessons.ts';
import type { Ticket } from './pipeline.ts';
import { asEvent, failed, mirrorFor, runVendor, type BuildResult, type StageContext, type StageJob } from './stages.ts';
import { visibleValue } from './text.ts';
import { ticketTextSchema } from './ticketFile.ts';
import type { AgentOutcome, OutputSpec, Vendor } from './vendors/types.ts';

/** Turns an idea into questions for the owner, or into a plan made of tickets. */

const REFINER_ROLE = readFileSync(join(import.meta.dirname, 'roles', 'refiner.md'), 'utf8');
const MAX_QUESTIONS = 3;
const MAX_TICKETS = 8;

const refineOutputSchema = z.strictObject({
  status: z.enum(['questions', 'plan']),
  questions: z.array(z.strictObject({ text: z.string().min(1), options: z.array(z.string()), recommendation: z.string() })),
  spec: z.string(),
  outOfScope: z.array(z.string()),
  tickets: z.array(z.strictObject({ title: z.string(), body: z.string(), acceptance: z.array(z.string()), after: z.number().nullable(), difficulty: z.enum(['simple', 'normal', 'hard']) })),
  lesson: z.string(),
});
type RefineOutput = z.infer<typeof refineOutputSchema>;

/** Things the reply's schema cannot say. */
function problemWith(output: RefineOutput): string | undefined {
  if (output.status === 'questions') return output.questions.length ? undefined : 'it wanted to ask something, but gave no question.';
  if (!output.tickets.length || output.tickets.length > MAX_TICKETS) return `a plan needs 1 to ${MAX_TICKETS} tickets.`;
  for (const [index, { after, difficulty: _difficulty, ...text }] of output.tickets.entries()) {
    const checked = ticketTextSchema.safeParse(text);
    if (!checked.success) return `ticket ${index + 1} of its plan is not usable: ${z.prettifyError(checked.error)}`;
    if (after !== null && !(Number.isInteger(after) && after >= 1 && after <= index)) return `ticket ${index + 1} of its plan depends on a ticket that does not come before it.`;
  }
  return undefined;
}

function readRefineOutput(value: unknown): AgentOutcome<RefineOutput> {
  const parsed = refineOutputSchema.safeParse(visibleValue(value));
  if (!parsed.success) return { kind: 'error', message: 'The agent did not return its plan in the expected form.' };
  const problem = problemWith(parsed.data);
  return problem ? { kind: 'error', message: problem } : { kind: 'ok', output: parsed.data };
}

const { $schema: _dialect, ...jsonSchema } = z.toJSONSchema(refineOutputSchema);
export const REFINE_OUTPUT: OutputSpec<RefineOutput> = { jsonSchema: JSON.stringify(jsonSchema), read: readRefineOutput };

export function refinerPrompt(idea: Ticket, lessons: readonly Lesson[] = []): string {
  const decisions = idea.decisions.map(entry => `- ${entry.question}\n  Answer: ${entry.answer}`);
  return [
    REFINER_ROLE, `## The idea\n\n${idea.body}\n`, ...lessonSection(lessons),
    ...(decisions.length ? [`## What the owner has said since\n\n${decisions.join('\n')}\n`] : []),
    ...(idea.plan ? [`## Your current plan\n\nChange it to match what the owner said last.\n\n\`\`\`json\n${JSON.stringify(idea.plan, null, 2)}\n\`\`\`\n`] : []),
  ].join('\n');
}

export async function refine(ctx: StageContext, job: StageJob, vendor: Vendor): Promise<BuildResult> {
  const { config } = ctx;
  const { ticket: idea } = job;
  const repo = repoConfig(config, idea.repo);
  const mirror = mirrorFor(config, repo, job.signal);
  const start = await mirror.fetch(repo.base, await ctx.publisherFor(repo).gitAuth(repo));
  // Whatever the agent changed in its copy is ignored.
  const { outcome } = await runVendor(ctx, job, vendor, { mirror, start, prompt: refinerPrompt(idea, ctx.lessonsFor(idea.repo)), minutes: config.limits.refineMinutes, spec: REFINE_OUTPUT, level: 'normal' });
  if (outcome.kind === 'limit' || outcome.kind === 'auth') return { kind: 'vendor_unavailable', outcome };
  if (outcome.kind === 'error') return failed(`${vendor.name}: ${outcome.message}`);
  const { status, questions, spec, outOfScope, tickets, lesson } = outcome.output;
  return asEvent(status === 'questions' ? { kind: 'asked', questions: questions.slice(0, MAX_QUESTIONS) } : { kind: 'proposed', plan: { spec, outOfScope, tickets }, lesson: lessonFrom(idea, lesson) });
}
