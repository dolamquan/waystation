import { spawn, type ChildProcess } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Whether anyone is using this computer, so it only helps when nobody is. */

export const IDLE_MINUTES = 10;
const STALE_MS = 30_000;
const KEEP_AWAKE = 'FOUNDRY_KEEP_AWAKE_FILE';

export interface Seen { readonly idleSeconds: number; readonly onBattery: boolean }
export interface Presence {
  /** Null while it is not known. */
  seen(): Seen | null;
  /** Keeps the computer from falling asleep in the middle of a job. */
  keepAwake(on: boolean): void;
  end(): void;
}

/** Prints "<seconds since the last key or mouse use> <power>" every few seconds, and ends when nobody reads it anymore. */
const WATCH = `$ErrorActionPreference='Stop'
Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public static class FoundryIdle{[StructLayout(LayoutKind.Sequential)]struct Info{public uint size;public uint time;}[DllImport("user32.dll")]static extern bool GetLastInputInfo(ref Info info);[DllImport("kernel32.dll")]public static extern uint SetThreadExecutionState(uint flags);public static uint Seconds(){var info=new Info();info.size=8;if(!GetLastInputInfo(ref info))return 0;return unchecked((uint)Environment.TickCount-info.time)/1000;}}'
Add-Type -AssemblyName System.Windows.Forms
while($true){
[Console]::Out.WriteLine([string][FoundryIdle]::Seconds()+' '+[System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus)
[Console]::Out.Flush()
if(Test-Path -LiteralPath $env:${KEEP_AWAKE}){[void][FoundryIdle]::SetThreadExecutionState(1)}
Start-Sleep -Seconds 5}`;

export function readSeen(line: string): Seen | null {
  const match = /^(\d+) (\w+)$/.exec(line.trim());
  return match ? { idleSeconds: Number(match[1]), onBattery: match[2] === 'Offline' } : null;
}

export class WindowsPresence implements Presence {
  private readonly marker: string;
  private child: ChildProcess | undefined;
  private last: { readonly seen: Seen; readonly at: number } | undefined;

  constructor(home: string) { this.marker = join(home, 'helper-keep-awake'); }

  private watch(): void {
    if (this.child) return;
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WATCH, 'utf16le').toString('base64')], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, [KEEP_AWAKE]: this.marker },
    });
    this.child = child;
    let rest = '';
    child.stdout.on('data', (chunk: Buffer) => {
      const lines = (rest + chunk.toString()).split('\n');
      rest = lines.pop() ?? '';
      const seen = lines.map(readSeen).findLast(entry => entry !== null);
      if (seen) this.last = { seen, at: Date.now() };
    });
    const gone = (): void => { if (this.child === child) this.child = undefined; };
    child.on('error', gone).on('exit', gone);
  }

  seen(): Seen | null {
    this.watch();
    return this.last && Date.now() - this.last.at < STALE_MS ? this.last.seen : null;
  }

  keepAwake(on: boolean): void {
    if (!on) { rmSync(this.marker, { force: true }); return; }
    this.watch();
    writeFileSync(this.marker, '');
  }

  end(): void {
    rmSync(this.marker, { force: true });
    this.child?.kill();
    this.child = undefined;
    this.last = undefined;
  }
}

/** Elsewhere there is no dependable way to tell, so such a computer helps only when set to do so always. */
const UNKNOWN: Presence = { seen: () => null, keepAwake: () => undefined, end: () => undefined };
export const presenceFor = (home: string): Presence => (process.platform === 'win32' ? new WindowsPresence(home) : UNKNOWN);

/** Why this computer should not take work now, or null when it may. */
export function inUse(mode: 'idle' | 'always', presence: Pick<Presence, 'seen'>): string | null {
  if (mode === 'always') return null;
  const seen = presence.seen();
  if (!seen) return 'Cannot tell yet whether someone is using this computer.';
  if (seen.onBattery) return 'Running on battery.';
  return seen.idleSeconds < IDLE_MINUTES * 60 ? 'In use.' : null;
}
