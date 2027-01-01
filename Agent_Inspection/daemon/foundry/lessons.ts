import type { Ticket } from './pipeline.ts';
import { clip, visible } from './text.ts';

/** What agents should remember about a repo. Side-effect free. */

export interface Lesson {
  readonly id: number;
  readonly repo: string;
  readonly text: string;
  /** Who wrote it. Only the owner's own words reach the reviewer, so an agent cannot talk it into going easy. */
  readonly by: 'agent' | 'you';
  readonly ticketId: number | null;
  readonly at: number;
}

export const MAX_LESSON = 300;
/** More than this and agents stop paying attention. The owner's stay; the oldest of the agents' make room. */
export const MAX_LESSONS = 30;

export const tidy = (text: string): string => clip(visible(text).replace(/\s+/g, ' ').trim(), MAX_LESSON);
const same = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
export const findSame = (lessons: readonly Lesson[], text: string): Lesson | undefined => lessons.find(lesson => same(lesson.text) === same(text));

/** The ones to drop, so the list stays short. */
export function surplus(lessons: readonly Lesson[]): readonly Lesson[] {
  const byAgents = lessons.filter(lesson => lesson.by === 'agent');
  return byAgents.slice(0, Math.max(0, lessons.length - MAX_LESSONS));
}

/** An agent can only learn from being corrected or answered. Otherwise it would write down whatever it likes. */
export const lessonFrom = (ticket: Pick<Ticket, 'feedback' | 'decisions'>, text: string): string | undefined =>
  (ticket.feedback !== null || ticket.decisions.length ? tidy(text) || undefined : undefined);

/** For an agent's instructions. Nothing when there is nothing to say. */
export const lessonSection = (lessons: readonly Lesson[]): string[] => (lessons.length ? [
  `## Lessons from earlier work in this repo\n\nKeep to these where they apply. The rules above, the ticket and the owner's decisions come first.\n\n${lessons.map(lesson => `- ${lesson.text}`).join('\n')}\n`,
] : []);
