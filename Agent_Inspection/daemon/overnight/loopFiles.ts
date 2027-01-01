import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, parse } from 'node:path';
import { UserError } from '../userError.ts';

/** Finds a loop made from this project, and reads and writes the two files its owner fills in. */

const STATE_DIR = '.overnight';
const GOALS_HEADING = 'What matters now';
const TODO_HEADING = 'Todo';
/** Marks the template's placeholder lines. The loop won't start while GOALS.md has one (runner.py). */
const EXAMPLE = '(example)';
const MAX_TEXT = 20_000;
const ITEM = /^\s*[-*]\s+(?:\[[ xX]\]\s+)?(.+?)\s*$/;

export interface LoopPlan {
  /** The loop refuses to start until its owner has written goals. */
  readonly needsGoals: boolean;
  readonly goals: string;
  readonly tasks: readonly string[];
}

/** Only a list item that starts with the marker is a placeholder, the same rule as backlog.py. */
const isExample = (line: string) => (ITEM.exec(line)?.[1] ?? line.trim()).toLowerCase().startsWith(EXAMPLE);
const hasExample = (text: string) => text.split(/\r?\n/).some(isExample);
const samePath = (a: string, b: string) => {
  const flat = (path: string) => path.replace(/[\\/]+/g, '/').replace(/\/$/, '');
  return process.platform === 'win32' ? flat(a).toLowerCase() === flat(b).toLowerCase() : flat(a) === flat(b);
};

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    // Only a missing file counts as empty: saving over one we could not read would lose it.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

/** The git checkout that holds `from`, if any. */
export function findRepoRoot(from: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

function originOf(clone: string): string {
  try {
    const config = readFileSync(join(clone, '.git', 'config'), 'utf8');
    const url = /\[remote "origin"\][^[]*?^\s*url\s*=\s*(.+?)\s*$/m.exec(config)?.[1] ?? '';
    return url.replace(/^"|"$/g, '').replace(/\\\\/g, '\\');
  } catch {
    return '';
  }
}

/** A loop in one of the usual places (`<repo>-overnight` beside the repo or in \code) that was cloned from `repoRoot`. */
export function findLoop(repoRoot: string): string | undefined {
  const name = `${basename(repoRoot)}-overnight`;
  return [join(dirname(repoRoot), name), join(parse(repoRoot).root, 'code', name)]
    .filter((clone) => existsSync(join(clone, STATE_DIR, 'overnight.json')) && samePath(originOf(clone), repoRoot))
    .map((clone) => join(clone, STATE_DIR))[0];
}

/** [first body line, end) of a "## heading" section. */
function section(lines: readonly string[], heading: string): readonly [number, number] | undefined {
  const start = lines.findIndex((line) => line.startsWith('## ') && line.slice(3).trim().toLowerCase() === heading.toLowerCase());
  if (start < 0) return undefined;
  const next = lines.findIndex((line, index) => index > start && line.startsWith('## '));
  return [start + 1, next < 0 ? lines.length : next];
}

function sectionBody(text: string, heading: string): string[] {
  const lines = text.split(/\r?\n/);
  const span = section(lines, heading);
  return span ? lines.slice(...span).filter((line) => !isExample(line)) : [];
}

function replaceSection(text: string, heading: string, body: readonly string[]): string {
  const lines = text.split(/\r?\n/);
  const span = section(lines, heading);
  const next = span
    ? [...lines.slice(0, span[0]), ...body, '', ...lines.slice(span[1])]
    : [...lines, '', `## ${heading}`, ...body];
  return `${next.join('\n').trimEnd()}\n`;
}

const todoItems = (text: string) => sectionBody(text, TODO_HEADING).flatMap((line) => ITEM.exec(line)?.[1] ?? []);

export function readPlan(stateDir: string): LoopPlan {
  const goalsText = readText(join(stateDir, 'GOALS.md'));
  return {
    needsGoals: !goalsText.trim() || hasExample(goalsText),
    goals: sectionBody(goalsText, GOALS_HEADING).join('\n').trim(),
    tasks: todoItems(readText(join(stateDir, 'BACKLOG.md'))),
  };
}

function cleanLines(value: unknown, what: string): string[] {
  if (typeof value !== 'string') throw new UserError(`${what} must be text.`);
  if (value.length > MAX_TEXT) throw new UserError(`${what} can be at most ${MAX_TEXT} characters.`);
  if (hasExample(value)) throw new UserError(`Remove "${EXAMPLE}" from your text: the loop treats those lines as placeholders.`);
  // "## " at the start of a line would begin a new section of the file.
  return value.trim().split(/\r?\n/).map((line) => line.replace(/^(?:##\s+)+/, '').trimEnd());
}

export interface PlanInput {
  readonly goals?: unknown;
  /** The goals the form was opened with, so saving never undoes an edit made to the file since. */
  readonly baseGoals?: unknown;
  readonly newTasks?: unknown;
}

/** Replaces the goals and adds tasks (one per line) that are not already waiting. */
export function writePlan(stateDir: string, input: PlanInput): void {
  const goals = cleanLines(input.goals, 'Goals').join('\n').trim();
  const current = readPlan(stateDir);
  // Goals written under other headings are valid too: then there is nothing to show or replace here.
  if (!goals && (current.needsGoals || current.goals)) throw new UserError('Write at least one goal.');
  if (goals !== current.goals && input.baseGoals !== current.goals) {
    throw new UserError('GOALS.md changed after you opened this form. Copy your text, choose Discard changes, then edit the new version.');
  }
  const wanted = cleanLines(input.newTasks ?? '', 'Tasks').map((line) => (ITEM.exec(line)?.[1] ?? line).trim()).filter(Boolean);

  const goalsPath = join(stateDir, 'GOALS.md');
  const backlogPath = join(stateDir, 'BACKLOG.md');
  const goalsText = readText(goalsPath) || '# Goals\n';
  const backlogText = readText(backlogPath) || '# Backlog\n';

  if (wanted.length) {
    const known = new Set(todoItems(backlogText).map((task) => task.toLowerCase()));
    const added = [...new Set(wanted)].filter((task) => !known.has(task.toLowerCase())).map((task) => `- [ ] ${task}`);
    const kept = sectionBody(backlogText, TODO_HEADING).filter((line) => line.trim());
    writeFileSync(backlogPath, replaceSection(backlogText, TODO_HEADING, [...kept, ...added]));
  }
  if (goals === current.goals && !current.needsGoals) return;
  const ownText = goalsText.split(/\r?\n/).filter((line) => !isExample(line)).join('\n');
  writeFileSync(goalsPath, replaceSection(ownText, GOALS_HEADING, goals.split('\n')));
}
