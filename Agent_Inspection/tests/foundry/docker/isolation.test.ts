import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { Mirror } from '../../../daemon/foundry/git.ts';
import { DockerSandbox, type AgentResult } from '../../../daemon/foundry/sandbox.ts';
import type { HomeFile } from '../../../daemon/foundry/vendors/types.ts';
import { makeRemote, tempDir } from '../helpers.ts';

/** Runs real containers. These are the guarantees the rest of Foundry relies on. */
const home = tempDir();
const sandbox = new DockerSandbox({ home, memory: '1g', cpus: 2 });
let mirror: Mirror;
let base: string;
let runs = 0;

interface Options { readonly prompt?: string; readonly timeoutMs?: number; readonly signal?: AbortSignal; readonly wrapUp?: AbortSignal }
interface Ran { readonly result: AgentResult; readonly out: string; readonly kept: HomeFile[] }

async function agent(script: string, options: Options = {}): Promise<Ran> {
  let out = '';
  let kept: HomeFile[] = [];
  const result = await sandbox.runAgent({
    runId: `t${runs += 1}`, bundle: await mirror.bundle(base), start: base, prompt: options.prompt ?? '', timeoutMs: options.timeoutMs ?? 60_000,
    signal: options.signal ?? new AbortController().signal, wrapUp: options.wrapUp ?? new AbortController().signal, onStdout: chunk => { out += chunk.toString(); },
    command: { args: ['sh', '-c', script], env: { AGENT_SECRET: 's3cret' }, files: [{ path: '.login/auth', content: 'old' }], keep: ['.login/auth'] },
  }, files => { kept = [...files]; });
  return { result, out, kept };
}

const docker = (...args: string[]): string => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const leftovers = (): string => {
  const mine = `label=${(sandbox as unknown as { label: string }).label}`;
  return [docker('volume', 'ls', '-q', '--filter', mine), docker('network', 'ls', '-q', '--filter', mine), docker('ps', '-aq', '--filter', mine, '--filter', 'ancestor=foundry-agent:local')].join('');
};

beforeAll(async () => {
  expect(await sandbox.ready(), 'run "foundry images" first').toBe(true);
  mirror = new Mirror(join(home, 'm.git'), makeRemote().remote);
  base = await mirror.fetch('main');
});
afterAll(async () => { await sandbox.recover([], () => undefined); });

describe('an agent run', () => {
  test('returns the work as a patch, passes the prompt, and gives back a renewed login', async () => {
    const { result, out, kept } = await agent('cat; echo two > b.txt; echo $AGENT_SECRET; cat ~/.login/auth; echo new > ~/.login/auth', { prompt: 'the prompt\n' });
    expect(out).toBe('the prompt\ns3cret\nold');
    expect(kept).toEqual([{ path: '.login/auth', content: 'new\n' }]);
    const sha = await mirror.commitPatch({ base, start: base, patch: result.patch, message: 'm', ticketId: 1 });
    expect(await mirror.readFile(sha, 'b.txt')).toBe('two\n');
    expect(leftovers()).toBe('');
  });

  test('has no way to reach the host, Docker, or root', async () => {
    const { out } = await agent(`
      id -u; ls /var/run/docker.sock 2>&1 | tail -c 30; echo
      grep CapEff /proc/self/status
      for host in host.docker.internal gateway.docker.internal 172.17.0.1 192.168.65.254; do
        curl -s --noproxy '*' --connect-timeout 3 -o /dev/null "http://$host:80/" && echo "REACHED $host"; done
      ip route 2>/dev/null; cat /proc/net/route | awk '$2=="00000000"{print "DEFAULT ROUTE"}'; ls /mnt /host 2>&1 | grep -ci users`);
    expect(out).toMatch(/^10001\n/);
    expect(out).toContain('No such file');
    expect(out).toMatch(/CapEff:\s+0{16}/);
    expect(out).not.toMatch(/REACHED|DEFAULT ROUTE/);
  });

  test('reaches only listed sites, and only through the proxy', async () => {
    const { out } = await agent(`
      code() { curl -s -o /dev/null --connect-timeout 8 -w "%{http_connect}" "$1"; }
      echo "npm $(code https://registry.npmjs.org/)"; echo "claude $(code https://api.anthropic.com/)"; echo "codex $(code https://chatgpt.com/)"
      echo "github $(code https://github.com/)"; echo "example $(code https://example.com/)"
      echo "address $(code https://1.1.1.1/)"
      echo "plain $(curl -s -o /dev/null -w '%{http_code}' http://registry.npmjs.org/)"
      echo "ssh $(code https://registry.npmjs.org:22/)"
      curl -s --noproxy '*' --connect-timeout 5 -o /dev/null https://1.1.1.1/ && echo DIRECT; getent hosts example.com && echo DNS; true`);
    for (const allowed of ['npm 200', 'claude 200', 'codex 200']) expect(out).toContain(allowed);
    for (const denied of ['github 403', 'example 403', 'address 403', 'plain 403', 'ssh 403']) expect(out).toContain(denied);
    expect(out).not.toMatch(/DIRECT|DNS/);
  });

  test('hostile git settings and a symlinked login file gain nothing', async () => {
    const { result, kept } = await agent(`
      git config core.fsmonitor 'touch /work/pwned; false'; git config diff.external 'echo pwned'
      printf '#!/bin/sh\\necho pwned' > .git/hooks/pre-commit; chmod +x .git/hooks/pre-commit
      ln -sf /etc/passwd ~/.login/auth; echo ok > b.txt`);
    expect(kept).toEqual([]);
    const sha = await mirror.commitPatch({ base, start: base, patch: result.patch, message: 'm', ticketId: 2 });
    expect(await mirror.readFile(sha, 'b.txt')).toBe('ok\n');
  });

  test('git settings that hang the export cannot leave a container behind', async () => {
    const { result } = await agent("git config core.fsmonitor 'sleep 5; false'; echo ok > b.txt");
    expect(result.patch.toString()).toContain('b.txt');
    expect(leftovers()).toBe('');
  });

  test('is really stopped by a timeout or a cancel', async () => {
    expect((await agent('sleep 600', { timeoutMs: 4_000 })).result.timedOut).toBe(true);
    await expect(agent('sleep 600', { signal: AbortSignal.timeout(12_000) })).rejects.toThrow();
    expect(leftovers()).toBe('');
  });

  test('keeps its work so far when the owner steps in', async () => {
    const { result } = await agent('echo half > half.txt; sleep 600', { wrapUp: AbortSignal.timeout(15_000) });
    expect(result.patch.toString()).toContain('+half');
    expect(leftovers()).toBe('');
  });
});

describe('checks', () => {
  const check = async (setup: string | undefined, ...scripts: string[]): Promise<{ name: string; ok: boolean; output: string }[]> => sandbox.runChecks({
    runId: `t${runs += 1}`, bundle: await mirror.bundle(base), timeoutMs: 30_000, signal: new AbortController().signal,
    rules: { setup, checks: scripts.map((script, index) => ({ name: `c${index}`, run: script })) },
  });

  test('setup reaches registries but not model APIs; checks reach nothing and hold no logins', async () => {
    const probe = 'curl -s -o /dev/null --connect-timeout 5 -w "%{http_connect} " ';
    const results = await check(`${probe} https://registry.npmjs.org/ > net.txt; ${probe} https://api.anthropic.com/ >> net.txt; true`,
      'cat net.txt a.txt; env | grep -ciE "token|secret|proxy=http"; curl -s --connect-timeout 3 https://registry.npmjs.org/ && echo ONLINE; true', 'echo broken; exit 3');
    expect(results[0]!.output).toContain('200 403');
    expect(results[0]!.output).toContain('one\n0\n');
    expect(results[0]!.output).not.toContain('ONLINE');
    expect(results[1]).toEqual({ name: 'c1', ok: false, output: 'broken\n' });
    expect(leftovers()).toBe('');
  });

  test('a failed setup is reported and skips the checks', async () => {
    expect(await check('echo no; exit 1', 'true')).toEqual([{ name: 'setup', ok: false, output: 'no\n' }]);
  });
});

test('recovery salvages the login from a crashed run, then removes only its own leftovers', async () => {
  const { label, prefix } = sandbox as unknown as { label: string; prefix: string };
  docker('volume', 'create', '--label', label, `${prefix}-dead-login`);
  docker('volume', 'create', '--label', 'foundry.instance=someone-else', `${prefix}-other`);
  docker('run', '--rm', '-v', `${prefix}-dead-login:/home/agent`, 'foundry-agent:local', 'sh', '-c', 'mkdir ~/.login; echo saved > ~/.login/auth');
  let kept: readonly HomeFile[] = [];
  await sandbox.recover(['.login/auth'], files => { kept = files; });
  expect(kept).toEqual([{ path: '.login/auth', content: 'saved\n' }]);
  expect(leftovers()).toBe('');
  expect(docker('volume', 'ls', '-q', '--filter', `name=${prefix}-other`)).toContain('other');
  docker('volume', 'rm', `${prefix}-other`);
});
