import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { TowerStore } from '../store/db.ts';
import { redact } from '../domain/text.ts';
import { resolveInsideCwd } from '../outputs/pathSafety.ts';
import type { ReviewComment, ReviewCommentView, RiskSeverity, SubmittedFinding } from '../../shared/review.ts';

const TABLE = 'review_comments';
export const MAX_COMMENT_CHARS = 4000;
const MAX_SUGGESTION_CHARS = 6000;
const MAX_EXCERPT_CHARS = 4000;
const MAX_PENDING_PER_AGENT = 100;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** How far from the original line a moved excerpt is searched for. */
const MOVE_WINDOW = 400;

export class ReviewInputError extends Error {}

const fail = (message: string): never => { throw new ReviewInputError(message); };

function text(value: unknown, label: string, max: number, required = true): string | undefined {
  if (value === undefined || value === null || value === '') return required ? fail(`${label} is required.`) : undefined;
  if (typeof value !== 'string') return fail(`${label} must be text.`);
  const normalized = value.replace(/\r\n/g, '\n');
  if (required && !normalized.trim()) return fail(`${label} is required.`);
  if (normalized.length > max) return fail(`${label} must be under ${max.toLocaleString('en-US')} characters.`);
  return normalized;
}

function lineNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 10_000_000) return fail(`${label} must be a line number.`);
  return value;
}

const severityOf = (value: unknown): RiskSeverity | undefined => (value === 'high' || value === 'medium' || value === 'low' ? value : undefined);

export interface NewComment {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly side: 'new' | 'old';
  readonly body: string;
  readonly suggestion?: string;
  readonly excerpt: string;
}

/** Validates an operator comment from the API. The path is checked against the folder by the caller. */
export function parseNewComment(raw: unknown): NewComment {
  const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : fail('Comment must be an object.');
  const startLine = lineNumber(body.startLine, 'Start line');
  const endLine = body.endLine === undefined ? startLine : lineNumber(body.endLine, 'End line');
  if (endLine < startLine) fail('The end line comes before the start line.');
  if (endLine - startLine > 500) fail('Select at most 500 lines for one comment.');
  return {
    path: text(body.path, 'File path', 1024) as string,
    startLine,
    endLine,
    side: body.side === 'old' ? 'old' : 'new',
    body: text(body.body, 'Comment', MAX_COMMENT_CHARS) as string,
    suggestion: text(body.suggestion, 'Suggested code', MAX_SUGGESTION_CHARS, false),
    excerpt: (text(body.excerpt, 'Selected code', MAX_EXCERPT_CHARS * 4, false) ?? '').slice(0, MAX_EXCERPT_CHARS),
  };
}

export class ReviewComments {
  constructor(private readonly store: TowerStore, private readonly now: () => number = Date.now) {}

  all(): ReviewComment[] {
    return this.store.loadRecords<ReviewComment>(TABLE);
  }

  list(agentId: string): ReviewComment[] {
    return this.all().filter((comment) => comment.agentId === agentId).sort((a, b) => a.createdAt - b.createdAt);
  }

  get(agentId: string, id: string): ReviewComment {
    const comment = this.store.loadRecord<ReviewComment>(TABLE, id);
    if (!comment || comment.agentId !== agentId) return fail('That comment no longer exists.');
    return comment;
  }

  private checkRoom(agentId: string): void {
    if (this.list(agentId).filter((comment) => comment.state === 'pending' && comment.decision !== 'rejected').length >= MAX_PENDING_PER_AGENT) {
      fail('This review already has 100 pending comments. Send or delete some first.');
    }
  }

  add(agentId: string, input: NewComment): ReviewComment {
    this.checkRoom(agentId);
    const now = this.now();
    const comment: ReviewComment = {
      id: `cmt_${randomBytes(6).toString('hex')}`, agentId, path: input.path, startLine: input.startLine, endLine: input.endLine,
      side: input.side, body: redact(input.body), ...(input.suggestion ? { suggestion: redact(input.suggestion) } : {}),
      excerpt: redact(input.excerpt), state: 'pending', source: 'operator', createdAt: now, updatedAt: now,
    };
    this.store.saveRecord(TABLE, comment);
    return comment;
  }

  /** Second-opinion findings arrive as proposals: they are never sent until the operator accepts them. */
  addFinding(agentId: string, reviewerName: string, finding: SubmittedFinding, excerpt: string): ReviewComment {
    this.checkRoom(agentId);
    const now = this.now();
    const body = [finding.title.trim(), finding.body?.trim()].filter(Boolean).join('\n\n').slice(0, MAX_COMMENT_CHARS);
    const severity = severityOf(finding.severity);
    const comment: ReviewComment = {
      id: `cmt_${randomBytes(6).toString('hex')}`, agentId, path: finding.path, startLine: finding.line,
      endLine: Math.max(finding.line, finding.endLine ?? finding.line), side: 'new', body: redact(body),
      ...(finding.suggestion ? { suggestion: redact(finding.suggestion.slice(0, MAX_SUGGESTION_CHARS)) } : {}),
      excerpt: redact(excerpt.slice(0, MAX_EXCERPT_CHARS)), state: 'pending', source: 'reviewer', decision: 'proposed', reviewerName,
      ...(severity ? { severity } : {}), createdAt: now, updatedAt: now,
    };
    this.store.saveRecord(TABLE, comment);
    return comment;
  }

  update(agentId: string, id: string, raw: unknown): ReviewComment {
    const current = this.get(agentId, id);
    if (current.state !== 'pending') fail('Sent comments can no longer be edited.');
    const body = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const decision = body.decision === 'accepted' || body.decision === 'rejected' ? body.decision : undefined;
    const next: ReviewComment = {
      ...current,
      ...(body.body !== undefined ? { body: redact(text(body.body, 'Comment', MAX_COMMENT_CHARS) as string) } : {}),
      ...(body.suggestion !== undefined ? { suggestion: body.suggestion ? redact(text(body.suggestion, 'Suggested code', MAX_SUGGESTION_CHARS) as string) : undefined } : {}),
      ...(decision && current.source === 'reviewer' ? { decision } : {}),
      updatedAt: this.now(),
    };
    this.store.saveRecord(TABLE, next);
    return next;
  }

  remove(agentId: string, id: string): void {
    this.get(agentId, id);
    this.store.deleteRecord(TABLE, id);
  }

  /** Pending comments that go out in the next send: the operator's own plus accepted findings. */
  sendable(agentId: string): ReviewComment[] {
    return this.list(agentId).filter((comment) => comment.state === 'pending' && (comment.source === 'operator' || comment.decision === 'accepted'));
  }

  /** Re-reads each comment, so one edited or deleted while the message was being delivered is not overwritten. */
  markSent(comments: readonly ReviewComment[]): void {
    const now = this.now();
    for (const sent of comments) {
      const current = this.store.loadRecord<ReviewComment>(TABLE, sent.id);
      if (current && current.state === 'pending') this.store.saveRecord(TABLE, { ...current, state: 'sent', sentAt: now, updatedAt: now });
    }
  }

  /** At approval: sent comments and rejected findings leave the active review. Pending ones stay. */
  archiveResolved(agentId: string): void {
    const now = this.now();
    for (const comment of this.list(agentId)) {
      if (comment.state === 'sent' || comment.decision === 'rejected') this.store.saveRecord(TABLE, { ...comment, state: 'archived', updatedAt: now });
    }
  }
}

function currentLines(cwd: string, path: string): string[] | undefined {
  const safe = resolveInsideCwd(cwd, path);
  if (!safe.exists) return undefined;
  const content = readFileSync(safe.abs);
  if (content.length > MAX_FILE_BYTES) return [];
  return content.toString('utf8').replace(/\r\n/g, '\n').split('\n');
}

/** Whether the commented lines are still where they were, moved, or gone (the agent rewrote them). */
export function anchorComment(comment: ReviewComment, cwd: string | undefined): ReviewCommentView {
  if (comment.side === 'old' || !comment.excerpt.trim() || !cwd) return { ...comment, anchor: 'current' };
  let lines: string[] | undefined;
  try {
    lines = currentLines(cwd, comment.path);
  } catch {
    return { ...comment, anchor: 'stale' };
  }
  if (!lines) return { ...comment, anchor: 'stale' };
  if (lines.length === 0) return { ...comment, anchor: 'current' };
  const fileLines = lines;
  const excerpt = comment.excerpt.split('\n');
  const matchesAt = (start: number) => excerpt.every((text, offset) => (fileLines[start - 1 + offset] ?? '').trimEnd() === text.trimEnd());
  if (matchesAt(comment.startLine)) return { ...comment, anchor: 'current' };
  for (let distance = 1; distance <= MOVE_WINDOW; distance++) {
    for (const start of [comment.startLine - distance, comment.startLine + distance]) {
      if (start >= 1 && matchesAt(start)) return { ...comment, anchor: 'moved', movedTo: start };
    }
  }
  return { ...comment, anchor: 'stale' };
}

const fence = (code: string): string => {
  const longest = Math.max(2, ...[...code.matchAll(/`+/g)].map((match) => match[0].length));
  return '`'.repeat(longest + 1);
};

const MAX_EXCERPT_LINES_IN_MESSAGE = 8;

function excerptBlock(excerpt: string): string {
  const lines = excerpt.split('\n');
  const shown = lines.slice(0, MAX_EXCERPT_LINES_IN_MESSAGE).join('\n');
  const more = lines.length > MAX_EXCERPT_LINES_IN_MESSAGE ? `\n… (${lines.length - MAX_EXCERPT_LINES_IN_MESSAGE} more lines)` : '';
  const marker = fence(shown);
  return `${marker}\n${shown}${more}\n${marker}`;
}

function formatOne(comment: ReviewComment, index: number): string {
  const range = comment.startLine === comment.endLine ? `${comment.startLine}` : `${comment.startLine}-${comment.endLine}`;
  const where = comment.side === 'old' ? `${comment.path} (removed lines ${range})` : `${comment.path}:${range}`;
  const from = comment.source === 'reviewer' ? ` (second opinion from ${comment.reviewerName ?? 'a reviewer'}, accepted by the operator)` : '';
  const parts = [`### ${index + 1}. ${where}${from}`];
  if (comment.excerpt.trim()) parts.push(`Comment on:\n${excerptBlock(comment.excerpt)}`);
  parts.push(comment.body.split('\n').map((text) => `> ${text}`).join('\n'));
  if (comment.suggestion) {
    const marker = fence(comment.suggestion);
    parts.push(`Suggested change:\n${marker}\n${comment.suggestion}\n${marker}`);
  }
  return parts.join('\n');
}

/** One message with every comment, numbered, each naming file:line and quoting the code it is about. */
export function formatFeedback(comments: readonly ReviewComment[]): string {
  const intro = `Code review from the operator in Waystation: ${comments.length} item${comments.length === 1 ? '' : 's'}. Address each numbered item (or explain why not), then reply with what you changed.`;
  return [intro, ...comments.map(formatOne)].join('\n\n');
}
