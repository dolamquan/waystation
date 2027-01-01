import { ControlError, controlState, startDispatcher, wanted } from './control.ts';
import { dispatcherRunning } from './store.ts';

const CHECK_MS = 15_000;
const MAX_WAIT_MS = 10 * 60_000;

/** Starts Foundry again after a crash or a reboot, for as long as the owner has it switched on. */
export class KeepRunning {
  private readonly home: string;
  private readonly start: (home: string) => void;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;
  private attempts = 0;
  private notBefore = 0;

  constructor(home: string, start: (home: string) => void = startDispatcher, now: () => number = Date.now) {
    this.home = home;
    this.start = start;
    this.now = now;
  }

  begin(): void {
    this.check();
    this.timer = setInterval(() => this.check(), CHECK_MS);
    this.timer.unref();
  }

  end(): void { clearInterval(this.timer); }

  /** Waits longer after each failed start, so a broken setup is not hammered. */
  check(): void {
    if (!wanted(this.home)) { this.attempts = 0; this.notBefore = 0; return; }
    if (dispatcherRunning(this.home)) {
      if (this.now() >= this.notBefore) this.attempts = 0;
      return;
    }
    if (this.now() < this.notBefore || controlState(this.home, false).starting) return;
    this.attempts += 1;
    this.notBefore = this.now() + Math.min(CHECK_MS * 2 ** this.attempts, MAX_WAIT_MS);
    try {
      this.start(this.home);
    } catch (error) {
      if (!(error instanceof ControlError)) console.error('[foundry] could not start:', error instanceof Error ? error.message : error);
    }
  }
}
