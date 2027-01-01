import type { Config, VendorName } from './config.ts';
import type { AgentOutcome } from './vendors/types.ts';
import type { Ticket } from './pipeline.ts';

/** Which model does a piece of work: a cheap one for simple tickets, the strongest for hard ones. Side-effect free. */

/** `normal` is whatever the agent uses when nobody picks a model. */
export const LEVELS = ['simple', 'normal', 'hard'] as const;
export type Level = (typeof LEVELS)[number];
/** Stands for the agent's own choice in config.yml. */
const OWN_CHOICE = 'default';

/** From the lists the agents' own tools give. Claude's names always mean its newest model of that kind. */
const MODELS: Readonly<Record<VendorName, Partial<Record<Level, string>>>> = {
  codex: { simple: 'gpt-6-luna', hard: 'gpt-6.2-astra' },
  claude: { simple: 'haiku', hard: 'opus' },
};

/** Every repair moves one step up, so a ticket that was harder than it looked does not stay with a weak model. */
export const buildLevel = ({ difficulty, repairs }: Pick<Ticket, 'difficulty' | 'repairs'>): Level =>
  LEVELS[Math.min(LEVELS.indexOf(difficulty ?? 'normal') + repairs, LEVELS.length - 1)]!;

/** Never the cheap model: a review is what lets work be merged without the owner looking. */
export const reviewLevel = ({ difficulty }: Pick<Ticket, 'difficulty'>): Level => (difficulty === 'hard' ? 'hard' : 'normal');

/** The model to ask for, or undefined for the agent's own choice. One name in config.yml counts for everything. */
export function modelFor({ models }: Pick<Config, 'models'>, vendor: VendorName, level: Level): string | undefined {
  const own = models[vendor];
  const name = typeof own === 'string' ? own : own?.[level] ?? MODELS[vendor][level];
  return name === OWN_CHOICE ? undefined : name;
}

const REFUSED = /\bmodel\b[\s\S]*(?:not (?:be )?(?:supported|available|found|exist|have access)|does ?n[o’']t exist|unknown|invalid|no access|not have access|requires a newer)|(?:unknown|invalid|unsupported) model/i;

/** Plans differ in which models they include, and some have a limit of their own. Then the agent's own choice can still do it. */
export const shouldUseOwnChoice = (model: string | undefined, outcome: AgentOutcome<unknown>): boolean =>
  model !== undefined && (outcome.kind === 'limit' || (outcome.kind === 'error' && REFUSED.test(outcome.message)));
