import { spawn } from 'node:child_process';

export interface ProcResult { readonly code: number; readonly stdout: Buffer; readonly stderr: string; readonly timedOut: boolean; readonly aborted: boolean }

export interface ProcOptions {
  readonly input?: string | Buffer;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly maxBytes?: number;
  /** Receives output as it arrives. With this set, stdout is not collected. */
  readonly onStdout?: (chunk: Buffer) => void;
}

export class ProcError extends Error {}

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const MAX_STDERR = 16_000;

/** Runs a program without a shell. Resolves for any exit code; rejects only if it cannot start or prints too much. */
export function run(command: string, args: readonly string[], options: ProcOptions = {}): Promise<ProcResult> {
  const { input, env, timeoutMs, signal, maxBytes = DEFAULT_MAX_BYTES, onStdout } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], { env: env ?? process.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = '';
    let timedOut = false;
    let overflow = false;
    let failure: Error | undefined;
    // Closing our ends matters: a grandchild (git's network helper, for one) can outlive the kill and hold them open.
    const kill = (): void => { child.kill('SIGKILL'); child.stdout.destroy(); child.stderr.destroy(); };
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    signal?.addEventListener('abort', kill, { once: true });
    if (signal?.aborted) kill();
    const cleanup = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', kill); };

    child.stdout.on('data', (chunk: Buffer) => {
      if (onStdout) {
        try {
          onStdout(chunk);
        } catch (error) {
          failure = error instanceof Error ? error : new Error(String(error));
          kill();
        }
        return;
      }
      size += chunk.length;
      if (size > maxBytes) { overflow = true; kill(); return; }
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-MAX_STDERR); });
    // The program may exit without reading its input; its exit code is what matters then.
    child.stdin.on('error', () => undefined);
    child.on('error', error => { cleanup(); reject(new ProcError(`Could not run ${command}: ${error.message}`)); });
    child.on('close', code => {
      cleanup();
      if (failure) { reject(failure); return; }
      if (overflow) { reject(new ProcError(`${command} printed more than ${maxBytes} bytes.`)); return; }
      resolve({ code: code ?? -1, stdout: Buffer.concat(chunks), stderr, timedOut, aborted: signal?.aborted ?? false });
    });
    child.stdin.end(input ?? '');
  });
}

/** Like `run`, but any non-zero exit is an error. */
export async function runOk(command: string, args: readonly string[], options: ProcOptions = {}): Promise<Buffer> {
  const result = await run(command, args, options);
  if (result.code !== 0) {
    const why = result.timedOut ? 'timed out' : result.aborted ? 'was cancelled' : `exited ${result.code}`;
    throw new ProcError(`${command} ${args[0] ?? ''} ${why}: ${result.stderr.trim().slice(-1000)}`);
  }
  return result.stdout;
}
