import { stopRequested } from './control.ts';
import type { Dispatcher } from './dispatcher.ts';

const STOP_POLL_MS = 500;

/** Resolves on Ctrl+C, a service stop, or Waystation's Stop button (Windows has no signal that ends a background process cleanly). */
export function stopAsked(home: string): Promise<void> {
  return new Promise(resolve => {
    const done = (): void => { clearInterval(timer); resolve(); };
    const timer = setInterval(() => { if (stopRequested(home)) done(); }, STOP_POLL_MS);
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
}

/** Runs the dispatcher until asked to stop. False means that happened during recovery, before any work had started. */
export async function supervise(dispatcher: Dispatcher, asked: Promise<void>, onChange: (state: 'running' | 'stopping') => void): Promise<boolean> {
  const recovered = await Promise.race([dispatcher.recover().then(() => true), asked.then(() => false)]);
  if (!recovered) return false;
  dispatcher.start();
  onChange('running');
  await asked;
  onChange('stopping');
  await dispatcher.stop();
  return true;
}
