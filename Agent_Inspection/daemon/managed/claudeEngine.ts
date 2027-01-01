import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { claudeExes } from './cliCommands.ts';

/**
 * Which Claude Code runs Waystation's agents. The Agent SDK carries a fixed copy, which stops knowing about new models
 * the day it is installed. The operator's own Claude Code updates itself, so it is used whenever it is newer.
 * Set WAYSTATION_CLAUDE_ENGINE=bundled to always use the SDK's copy.
 */
export interface ClaudeEngine {
  /** Undefined for the SDK's own copy. */
  readonly path?: string;
  readonly version?: string;
}

interface InstalledEngine { readonly path: string; readonly version: string }

const VERSION_TIMEOUT_MS = 5000;
const RETRY_MS = 60_000;

export const versionOf = (text: string): string | undefined => /\b(\d+\.\d+\.\d+)\b/.exec(text)?.[1];

export function isNewer(candidate: string, than: string): boolean {
  const [a, b] = [candidate, than].map((version) => version.split('.').map(Number));
  const at = a!.findIndex((part, index) => part !== b![index]);
  return at >= 0 && a![at]! > b![at]!;
}

export const newest = (engines: readonly InstalledEngine[]): InstalledEngine | undefined =>
  engines.reduce<InstalledEngine | undefined>((best, engine) => !best || isNewer(engine.version, best.version) ? engine : best, undefined);

export function chooseEngine(bundled: string | undefined, installed: InstalledEngine | undefined): ClaudeEngine {
  return installed && bundled && isNewer(installed.version, bundled) ? installed : { version: bundled };
}

let bundledVersion: string | undefined;
function readBundledVersion(): string | undefined {
  try {
    const folder = dirname(createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk'));
    return bundledVersion ??= (JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')) as { claudeCodeVersion?: string }).claudeCodeVersion;
  } catch { return undefined; }
}

interface Probe { readonly version?: string; readonly retryAt?: number }
/** Versions by file as it is now: an update replaces the file, so its size and time say when to ask again. */
const probes = new Map<string, Probe>();

function probe(path: string): string | undefined {
  try {
    const { mtimeMs, size } = statSync(path);
    const key = `${path}|${mtimeMs}|${size}`;
    const known = probes.get(key);
    if (known && (known.version || Date.now() < known.retryAt!)) return known.version;
    // Kept if the check fails, so a busy or half-updated file is asked again soon, but not on every launch.
    probes.set(key, { retryAt: Date.now() + RETRY_MS });
    const version = versionOf(execFileSync(path, ['--version'], { encoding: 'utf8', timeout: VERSION_TIMEOUT_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }));
    if (version) probes.set(key, { version });
    return version;
  } catch (error) {
    console.error('[claude] an installed Claude Code did not report its version:', (error as Error).message);
    return undefined;
  }
}

/** The newest installed copy (an old npm install can linger beside a newer native one), or the one the operator named. */
function installedEngine(): InstalledEngine | undefined {
  const found = process.env.AGENT_TOWER_CLAUDE_EXE ? claudeExes().slice(0, 1) : claudeExes();
  return newest(found.flatMap((path) => { const version = probe(path); return version ? [{ path, version }] : []; }));
}

export function claudeEngine(): ClaudeEngine {
  return chooseEngine(readBundledVersion(), process.env.WAYSTATION_CLAUDE_ENGINE === 'bundled' ? undefined : installedEngine());
}

/** The SDK option that selects the engine. */
export function engineOption(): { readonly pathToClaudeCodeExecutable?: string } {
  const { path } = claudeEngine();
  return path ? { pathToClaudeCodeExecutable: path } : {};
}
