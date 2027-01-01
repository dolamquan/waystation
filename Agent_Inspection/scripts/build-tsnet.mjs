#!/usr/bin/env node
// Builds the built-in Tailscale helper (tsnet/main.go) into build/tsnet/, where the daemon finds it.
// Needs Go 1.25 or newer (https://go.dev/dl). Usage: npm run tsnet:build
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = join(ROOT, 'tsnet');
const OUT_DIR = join(ROOT, 'build', 'tsnet');
const BINARY = process.platform === 'win32' ? 'waystation-tsnet.exe' : 'waystation-tsnet';
/** Where the official installer puts Go, for shells opened before it was installed. */
const KNOWN_GO = process.platform === 'win32' ? 'C:\\Program Files\\Go\\bin\\go.exe' : '/usr/local/go/bin/go';

function findGo() {
  if (process.env.GO_BINARY) return process.env.GO_BINARY;
  return existsSync(KNOWN_GO) ? KNOWN_GO : 'go';
}

/** @param {string} command @param {string[]} args */
function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: SOURCE, stdio: 'inherit', windowsHide: true, env: { ...process.env, CGO_ENABLED: '0' } });
    child.on('error', (error) => reject(new Error(`${command} could not run (${error.message}). Install Go from https://go.dev/dl.`)));
    child.on('exit', (code) => (code === 0 ? resolve(undefined) : reject(new Error(`go ${args[0]} exited with code ${code}`))));
  });
}

export async function buildTsnet() {
  mkdirSync(OUT_DIR, { recursive: true });
  const output = join(OUT_DIR, BINARY);
  await run(findGo(), ['build', '-trimpath', '-ldflags', '-s -w', '-o', output, '.']);
  return output;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  buildTsnet()
    .then((output) => console.log(`Built ${output}`))
    .catch((error) => { console.error(`Building the Tailscale helper failed: ${error.message}`); process.exitCode = 1; });
}
