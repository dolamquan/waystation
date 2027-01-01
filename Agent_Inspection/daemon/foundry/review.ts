import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { repoConfig } from './config.ts';
import { lessonSection, type Lesson } from './lessons.ts';
import { reviewLevel } from './models.ts';
import type { Review, Ticket } from './pipeline.ts';
import { asEvent, failed, mirrorFor, runVendor, type BuildResult, type StageContext, type StageJob } from './stages.ts';
import { clip, visibleValue } from './text.ts';
import type { AgentOutcome, OutputSpec, Vendor } from './vendors/types.ts';

/** A second agent reads the work of the first before the owner sees it. */

const REVIEWER_ROLE = readFileSync(join(import.meta.dirname, 'roles', 'reviewer.md'), 'utf8');
const MAX_FINDINGS = 20;
const MAX_TEXT = 1_500;
const MAX_RISK = 300;

const reviewOutputSchema = z.strictObject({
  summary: z.string(),
  findings: z.array(z.strictObject({ severity: z.enum(['blocking', 'minor']), file: z.string(), problem: z.string().min(1), suggestion: z.string() })),
  risk: z.string(),
});
export type ReviewOutput = z.infer<typeof reviewOutputSchema>;

function readReviewOutput(value: unknown): AgentOutcome<ReviewOutput> {
  const parsed = reviewOutputSchema.safeParse(visibleValue(value));
  if (!parsed.success) return { kind: 'error', message: 'The reviewer did not return its result in the expected form.' };
  const { summary, findings, risk } = parsed.data;
  // Blocking ones first, so the cap can only drop minor ones or the tail of a very long list.
  const kept = findings.toSorted((a, b) => Number(b.severity === 'blocking') - Number(a.severity === 'blocking')).slice(0, MAX_FINDINGS)
    .map(({ severity, file, problem, suggestion }) => ({ severity, file: clip(file, 300), problem: clip(problem, MAX_TEXT), suggestion: clip(suggestion, MAX_TEXT) }));
  return { kind: 'ok', output: { summary: clip(summary, MAX_TEXT), findings: kept, risk: clip(risk.trim(), MAX_RISK) } };
}

const { $schema: _dialect, ...jsonSchema } = z.toJSONSchema(reviewOutputSchema);
export const REVIEW_OUTPUT: OutputSpec<ReviewOutput> = { jsonSchema: JSON.stringify(jsonSchema), read: readReviewOutput };

const listed = (review: Review): string => review.findings.map(({ severity, file, problem }) => `- ${severity}${file ? `, ${file}` : ''}: ${problem}`).join('\n');

export function reviewerPrompt(ticket: Ticket, lessons: readonly Lesson[] = []): string {
  const decisions = ticket.decisions.map(entry => `- ${entry.question}\n  Answer: ${entry.answer}`);
  const earlier = ticket.review?.findings.length ? ticket.review : null;
  return [
    REVIEWER_ROLE, `## Ticket ${ticket.id}: ${ticket.title}\n\n${ticket.body}\n`,
    `## Acceptance criteria\n\n${ticket.acceptance.map(item => `- ${item}`).join('\n')}\n`,
    ...lessonSection(lessons.filter(lesson => lesson.by === 'you')),
    ...(decisions.length ? [`## Decisions already made by the owner\n\n${decisions.join('\n')}\n`] : []),
    `## The work\n\nThe folder holds the finished work. See what changed with:\n\n    git diff ${ticket.base} ${ticket.candidate}\n\nFiles that instruct agents, such as AGENTS.md, are shown here as they were before this work. If the diff changes them, judge that change too.\n`,
    `## What the builder says it did\n\n${ticket.summary || '(nothing)'}\n`,
    ...(earlier ? [`## Your findings last time\n\n${listed(earlier)}\n`] : []),
  ].join('\n');
}

export async function review(ctx: StageContext, job: StageJob, vendor: Vendor): Promise<BuildResult> {
  const { config } = ctx;
  const { ticket } = job;
  if (!ticket.candidate || !ticket.base) return asEvent({ kind: 'block', message: 'There is no work to review.' });
  const mirror = mirrorFor(config, repoConfig(config, ticket.repo), job.signal);
  const start = await mirror.withInstructionsOf(ticket.base, ticket.candidate);
  // Whatever the reviewer changed in its copy is ignored.
  const { outcome } = await runVendor(ctx, job, vendor, { mirror, start, prompt: reviewerPrompt(ticket, ctx.lessonsFor(ticket.repo)), minutes: config.limits.reviewMinutes, spec: REVIEW_OUTPUT, level: reviewLevel(ticket) });
  if (outcome.kind === 'limit' || outcome.kind === 'auth') return { kind: 'vendor_unavailable', outcome };
  if (outcome.kind === 'error') return failed(`${vendor.name}: ${outcome.message}`);
  return asEvent({ kind: 'reviewed', review: { by: vendor.name, sha: ticket.candidate, ...outcome.output } });
}
