#!/usr/bin/env node
// Downloads the Node.js runtime bundled with the installed desktop app into build/node/.
// The daemon, MCP helpers, Claude hooks and agent CLIs all expect regular Node (not Electron),
// so installed users never need to install Node themselves.
// Usage: node scripts/fetch-node.mjs   (override with WAYSTATION_BUNDLED_NODE=v22.x.y)
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Latest Node 22 LTS security release at the time of packaging; matches the tested major. */
export const BUNDLED_NODE_VERSION = 'v22.23.5';
const DIST = 'https://nodejs.org/dist';
const PLATFORM = 'win-x64';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'build', 'node');

/** @param {string} shasums @param {string} file @returns {string | undefined} */
export function expectedSha256(shasums, file) {
  for (const line of shasums.split('\n')) {
    const [hash, name] = line.trim().split(/\s+/);
    if (name === file && /^[a-f0-9]{64}$/.test(hash ?? '')) return hash;
  }
  return undefined;
}

/** @param {string} url */
async function download(url) {
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new Error(`Download failed (HTTP ${response.status}): ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

export async function fetchNode(version = process.env.WAYSTATION_BUNDLED_NODE ?? BUNDLED_NODE_VERSION) {
  if (!/^v\d+\.\d+\.\d+$/.test(version)) throw new Error(`Invalid Node version: ${version}`);
  const target = join(OUT_DIR, 'node.exe');
  const marker = join(OUT_DIR, 'version.txt');
  if (existsSync(target) && existsSync(marker) && readFileSync(marker, 'utf8').trim() === version) {
    console.log(`Bundled Node ${version} is ready.`);
    return target;
  }
  console.log(`Downloading Node ${version} (${PLATFORM})…`);
  const shasums = (await download(`${DIST}/${version}/SHASUMS256.txt`)).toString('utf8');
  const expected = expectedSha256(shasums, `${PLATFORM}/node.exe`);
  if (!expected) throw new Error(`No checksum for ${PLATFORM}/node.exe in Node ${version}.`);
  const binary = await download(`${DIST}/${version}/${PLATFORM}/node.exe`);
  const actual = createHash('sha256').update(binary).digest('hex');
  if (actual !== expected) throw new Error(`Checksum mismatch for node.exe (expected ${expected}, got ${actual}).`);
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(`${target}.partial`, binary);
  renameSync(`${target}.partial`, target);
  writeFileSync(marker, `${version}\n`);
  console.log(`Bundled Node ${version} verified and saved to build/node/.`);
  return target;
}

const samePath = (a, b) => resolve(a).toLowerCase() === resolve(b).toLowerCase();
if (process.argv[1] && samePath(fileURLToPath(import.meta.url), process.argv[1])) {
  fetchNode().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
