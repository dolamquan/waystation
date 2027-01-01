import type { DiffFile, EvidenceWarning, ReviewCheck } from '../../shared/review.ts';
import { isDocPath, isTestPath } from './risk.ts';

/**
 * Compares what the agent's final message claims with what the diff and the recorded checks show. A claim is
 * never treated as evidence; only changed files and tool outcomes are.
 */

const CLAIMS_TESTS_WRITTEN = /\b(add(?:ed|s|ing)?|wr(?:ote|ite|itten|iting)|creat(?:ed|e|ing)|updat(?:ed|e|ing)|extend(?:ed)?|cover(?:ed)?)\b[^.\n]{0,60}\b(unit |integration |e2e |regression )?tests?\b/i;
const CLAIMS_TESTS_PASS = /\b(all )?(tests?|test suite|checks?|build)\b[^.\n]{0,30}\b(pass(?:es|ed|ing)?|green|succeed(?:s|ed)?)\b|\bpassing\b/i;
const CLAIMS_DOCS = /\b(updat(?:ed|e)|add(?:ed)?|wr(?:ote|ite))\b[^.\n]{0,40}\b(docs?|documentation|readme|changelog)\b/i;
const CLAIMS_CHANGES = /\b(fix(?:ed)?|implement(?:ed)?|add(?:ed)?|chang(?:ed)?|updat(?:ed)?|refactor(?:ed)?|renam(?:ed)?|remov(?:ed)?)\b/i;
const NEGATED = /\b(didn['’]?t|did not|no|not|without|couldn['’]?t|unable)\b[^.\n]{0,20}$/i;

function claims(summary: string, pattern: RegExp): boolean {
  const match = pattern.exec(summary);
  if (!match) return false;
  return !NEGATED.test(summary.slice(Math.max(0, match.index - 40), match.index));
}

export interface EvidenceInput {
  readonly summary?: string;
  readonly files: readonly DiffFile[];
  readonly checks: readonly ReviewCheck[];
  readonly lastEditAt?: number;
}

/** The latest outcome of each distinct check command. */
function latestChecks(checks: readonly ReviewCheck[]): ReviewCheck[] {
  const latest = new Map<string, ReviewCheck>();
  for (const check of checks) {
    const seen = latest.get(check.command);
    if (!seen || seen.ts <= check.ts) latest.set(check.command, check);
  }
  return [...latest.values()];
}

function checkWarnings(input: EvidenceInput): EvidenceWarning[] {
  const latest = latestChecks(input.checks);
  const warnings: EvidenceWarning[] = [];
  const failing = latest.filter((check) => check.outcome === 'failed');
  if (failing.length) warnings.push({ kind: 'check-failing', message: `The last run of ${failing.map((check) => `\`${check.command}\``).join(', ')} failed.` });
  const lastEditAt = input.lastEditAt;
  if (lastEditAt !== undefined && latest.length > 0 && latest.every((check) => check.ts < lastEditAt)) {
    warnings.push({ kind: 'checks-before-edit', message: 'Every recorded check ran before the last edit, so none of them covers the final code.' });
  }
  return warnings;
}

function claimWarnings(input: EvidenceInput): EvidenceWarning[] {
  const summary = input.summary ?? '';
  if (!summary.trim()) return [];
  const warnings: EvidenceWarning[] = [];
  const changed = input.files.filter((file) => file.status !== 'deleted');
  if (claims(summary, CLAIMS_TESTS_WRITTEN) && !changed.some((file) => isTestPath(file.path))) {
    warnings.push({ kind: 'tests-claimed', message: 'The summary says tests were added or updated, but no test file changed in this scope.' });
  }
  const passed = latestChecks(input.checks).some((check) => check.outcome === 'passed');
  if (claims(summary, CLAIMS_TESTS_PASS) && !passed) {
    warnings.push({ kind: 'tests-pass-claimed', message: 'The summary says checks pass, but no passing test, build or lint run was recorded.' });
  }
  if (claims(summary, CLAIMS_DOCS) && !changed.some((file) => isDocPath(file.path))) {
    warnings.push({ kind: 'docs-claimed', message: 'The summary says documentation was updated, but no documentation file changed in this scope.' });
  }
  if (input.files.length === 0 && claims(summary, CLAIMS_CHANGES)) {
    warnings.push({ kind: 'changes-claimed', message: 'The summary describes changes, but no files changed in this scope.' });
  }
  return warnings;
}

export function evidenceWarnings(input: EvidenceInput): EvidenceWarning[] {
  return [...claimWarnings(input), ...checkWarnings(input)];
}
