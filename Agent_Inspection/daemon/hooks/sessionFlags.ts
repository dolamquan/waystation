import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { paths } from '../config.ts';
import { SAFE_ID, inboxDir, interceptFlagPath, reviewGateFlagPath } from './hookLogic.mjs';

function assertSafe(sessionId: string): void {
  if (!SAFE_ID.test(sessionId)) throw new Error(`invalid session id: ${sessionId}`);
}

/** File-based flags the hook script reads without talking to the daemon (keeps the hook fast path cheap). */
export class SessionFlags {
  private lastTicketTime = 0;

  constructor(private readonly towerHome: string = paths.towerHome) {}

  isIntercepting(sessionId: string): boolean {
    return SAFE_ID.test(sessionId) && existsSync(interceptFlagPath(this.towerHome, sessionId));
  }

  setIntercepting(sessionId: string, on: boolean): void {
    assertSafe(sessionId);
    const flag = interceptFlagPath(this.towerHome, sessionId);
    if (on) {
      mkdirSync(dirname(flag), { recursive: true });
      writeFileSync(flag, String(Date.now()));
    } else {
      rmSync(flag, { force: true });
    }
  }

  /** "Require review before commit": the hook asks the daemon before git commit/push in this session. */
  setReviewGate(sessionId: string, on: boolean): void {
    assertSafe(sessionId);
    const flag = reviewGateFlagPath(this.towerHome, sessionId);
    if (on) {
      mkdirSync(dirname(flag), { recursive: true });
      writeFileSync(flag, String(Date.now()));
    } else {
      rmSync(flag, { force: true });
    }
  }

  /** Session ids with Intercept on. */
  interceptedSessions(): string[] {
    try {
      return readdirSync(join(this.towerHome, 'intercept')).filter((name) => SAFE_ID.test(name));
    } catch {
      return [];
    }
  }

  queuedInstructions(sessionId: string): string[] {
    assertSafe(sessionId);
    const dir = inboxDir(this.towerHome, sessionId);
    try {
      return readdirSync(dir).filter((name) => name.endsWith('.json')).sort().flatMap((name) => {
        try {
          const text: unknown = JSON.parse(readFileSync(join(dir, name), 'utf8'));
          return typeof text === 'string' ? [text] : [];
        } catch {
          return [];
        }
      });
    } catch {
      return [];
    }
  }

  /** Each instruction is its own file: writers never touch files a hook may be claiming. */
  queueInstruction(sessionId: string, text: string): string {
    assertSafe(sessionId);
    const dir = inboxDir(this.towerHome, sessionId);
    mkdirSync(dir, { recursive: true });
    // Readers sort by filename. Preserve insertion order even within one clock tick.
    this.lastTicketTime = Math.max(Date.now(), this.lastTicketTime + 1);
    const name = `${String(this.lastTicketTime).padStart(15, '0')}-${randomBytes(4).toString('hex')}`;
    const tmp = join(dir, `${name}.tmp`);
    writeFileSync(tmp, JSON.stringify(text));
    renameSync(tmp, join(dir, `${name}.json`));
    return `${name}.json`;
  }

  /** Editing and cancellation compete with the hook's atomic claim, never overwrite claimed input. */
  changeInstruction(sessionId: string, file: string, text?: string): boolean {
    assertSafe(sessionId);
    if (!/^\d{15}-[a-f0-9]{8}\.json$/.test(file)) throw new Error('Invalid instruction ticket.');
    const target = join(inboxDir(this.towerHome, sessionId), file);
    const claimed = `${target}.edit-${randomBytes(4).toString('hex')}`;
    try { renameSync(target, claimed); } catch { return false; }
    try {
      if (text !== undefined) { writeFileSync(claimed, JSON.stringify(text)); renameSync(claimed, target); }
      else rmSync(claimed, { force: true });
      return true;
    } catch (error) {
      // Preserve the claimed ticket for inspection instead of submitting a partially edited instruction.
      throw error;
    }
  }

  clearInbox(sessionId: string): void {
    assertSafe(sessionId);
    rmSync(inboxDir(this.towerHome, sessionId), { recursive: true, force: true });
  }

  /** Forget everything about a session (it ended). */
  forget(sessionId: string): void {
    if (!SAFE_ID.test(sessionId)) return;
    this.setIntercepting(sessionId, false);
    this.clearInbox(sessionId);
  }
}
