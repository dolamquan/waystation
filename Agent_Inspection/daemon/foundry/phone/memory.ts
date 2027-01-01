import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

/** What a sent message was about, so a button press or a reply acts on exactly what was on screen. */
export type Context =
  /** `answers` holds the replies to earlier questions of the same round. */
  | { readonly kind: 'question'; readonly id: number; readonly epoch: number; readonly answers: readonly string[] }
  | { readonly kind: 'plan'; readonly id: number; readonly epoch: number; readonly hash: string }
  | { readonly kind: 'revise'; readonly id: number; readonly epoch: number }
  | { readonly kind: 'draft'; readonly id: number; readonly epoch: number; readonly hash: string }
  | { readonly kind: 'stuck'; readonly id: number; readonly epoch: number; readonly sha?: string | null }
  | { readonly kind: 'done'; readonly id: number; readonly sha: string; readonly repo: string }
  | { readonly kind: 'merge'; readonly id: number; readonly sha: string; readonly repo: string }
  | { readonly kind: 'yours'; readonly id: number; readonly epoch: number }
  | { readonly kind: 'repo'; readonly repo: string }
  /** Text that arrived without saying what it was for, and what it could be. */
  | { readonly kind: 'text'; readonly text: string; readonly choices: readonly TextUse[] };
export type TextUse = { readonly idea: string } | { readonly answer: number; readonly epoch: number };

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS facts (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY, context TEXT NOT NULL);
`;
const BUSY_TIMEOUT_MS = 5_000;
const KEEP_MESSAGES = 500;
const PROBLEM = 'problem';
const TOLD = 'told:';
const ANSWERS = 'answers:';
const databasePath = (home: string): string => join(home, 'phone.db');

/** What the bot has to remember across restarts. Only the bot writes here. */
export class PhoneMemory {
  private readonly db: DatabaseSync;

  constructor(home: string) {
    this.db = new DatabaseSync(databasePath(home));
    this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA journal_mode = WAL;`);
    this.db.exec(SCHEMA);
  }

  static problemIn(home: string): string | null {
    if (!existsSync(databasePath(home))) return null;
    const memory = new PhoneMemory(home);
    try {
      return memory.fact(PROBLEM) || null;
    } finally {
      memory.close();
    }
  }

  close(): void { this.db.close(); }

  private fact(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM facts WHERE key = ?').get(key);
    return row ? String(row.value) : undefined;
  }

  private setFact(key: string, value: string): void {
    this.db.prepare('INSERT OR REPLACE INTO facts (key, value) VALUES (?, ?)').run(key, value);
  }

  setProblem(message: string): void { if ((this.fact(PROBLEM) ?? '') !== message) this.setFact(PROBLEM, message); }

  /** Each bot numbers its own messages, so the place reached is kept per bot. */
  offset(botId: string): number { return Number(this.fact(`offset:${botId}`) ?? 0); }
  setOffset(botId: string, offset: number): void { this.setFact(`offset:${botId}`, String(offset)); }

  /** Whether the owner has already been told this about `subject`. */
  told(subject: string, what: string): boolean { return this.fact(TOLD + subject) === what; }
  setTold(subject: string, what: string): void { this.setFact(TOLD + subject, what); }
  forgetTold(subject: string): void { this.db.prepare('DELETE FROM facts WHERE key = ?').run(TOLD + subject); }

  /** Replies so far to a round of questions, kept until the last one is in. */
  answers(id: number, epoch: number): readonly string[] { return JSON.parse(this.fact(`${ANSWERS}${id}:${epoch}`) ?? '[]') as string[]; }
  setAnswers(id: number, epoch: number, answers: readonly string[]): void { this.setFact(`${ANSWERS}${id}:${epoch}`, JSON.stringify(answers)); }
  forgetAnswers(id: number): void { this.db.prepare('DELETE FROM facts WHERE key LIKE ?').run(`${ANSWERS}${id}:%`); }

  remember(messages: readonly number[], context: Context): void {
    messages.forEach(message => { this.db.prepare('INSERT OR REPLACE INTO messages (id, context) VALUES (?, ?)').run(message, JSON.stringify(context)); });
    this.db.prepare('DELETE FROM messages WHERE id <= (SELECT MAX(id) FROM messages) - ?').run(KEEP_MESSAGES);
  }

  context(message: number): Context | undefined {
    const row = this.db.prepare('SELECT context FROM messages WHERE id = ?').get(message);
    return row ? JSON.parse(String(row.context)) as Context : undefined;
  }

  forget(message: number): void { this.db.prepare('DELETE FROM messages WHERE id = ?').run(message); }

  /** For a new owner: nothing said to the last one counts. */
  startOver(): void {
    this.db.exec('DELETE FROM messages');
    this.db.prepare('DELETE FROM facts WHERE key LIKE ?').run(`${TOLD}%`);
    this.db.prepare('DELETE FROM facts WHERE key LIKE ?').run(`${ANSWERS}%`);
  }
}
