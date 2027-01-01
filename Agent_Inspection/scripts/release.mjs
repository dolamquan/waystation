#!/usr/bin/env node
// Cuts a Waystation desktop release. See docs/releasing.md.
//
//   npm run release -- patch            bump, commit, tag vX.Y.Z and push; GitHub Actions builds and publishes
//   npm run release -- minor --local    bump, build and publish from this machine (GitHub: needs GH_TOKEN)
//   npm run release -- 1.2.0 --dry-run  show what would happen and check the guards, change nothing
//
// The bump is patch | minor | major or an explicit X.Y.Z. The feed provider comes from `publish` in
// electron-builder.yml: `github` (GitHub Releases) or `generic` (any static HTTPS host; built locally,
// then you upload the files it lists).
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;
const BUMPS = new Set(['patch', 'minor', 'major']);
export const RELEASE_WORKFLOW = '.github/workflows/release-desktop.yml';

/** @param {string} version @returns {[number, number, number]} */
function parseVersion(version) {
  const match = VERSION_PATTERN.exec(version);
  if (!match) throw new Error(`"${version}" is not a plain X.Y.Z version.`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** @param {string} a @param {string} b @returns {number} negative, zero or positive */
export function compareVersions(a, b) {
  const left = parseVersion(a), right = parseVersion(b);
  for (let i = 0; i < 3; i += 1) if (left[i] !== right[i]) return left[i] - right[i];
  return 0;
}

/**
 * The version after a bump. Explicit versions must be plain X.Y.Z and newer than the current one,
 * because installed apps only update to a higher version.
 * @param {string} current @param {string} bump
 */
export function nextVersion(current, bump) {
  const [major, minor, patch] = parseVersion(current);
  if (bump === 'major') return `${major + 1}.0.0`;
  if (bump === 'minor') return `${major}.${minor + 1}.0`;
  if (bump === 'patch') return `${major}.${minor}.${patch + 1}`;
  parseVersion(bump);
  if (compareVersions(bump, current) <= 0) throw new Error(`${bump} is not newer than the current version ${current}.`);
  return bump;
}

/**
 * The first publish provider in electron-builder.yml (`github` or `generic`), or undefined.
 * @param {string} yamlText
 */
export function publishProvider(yamlText) {
  const block = /^publish:\s*\n((?:[ \t]+.*\n?|\s*\n)*)/m.exec(yamlText);
  const provider = block && /^\s*-?\s*provider:\s*["']?([\w-]+)/m.exec(block[1]);
  return provider?.[1];
}

/** @param {string[]} argv */
export function parseReleaseArgs(argv) {
  const flags = new Set(argv.filter((arg) => arg.startsWith('--')));
  const positional = argv.filter((arg) => !arg.startsWith('--'));
  const unknown = [...flags].filter((flag) => !['--local', '--dry-run'].includes(flag));
  if (unknown.length) throw new Error(`Unknown option ${unknown.join(', ')}.`);
  if (positional.length !== 1) throw new Error('Usage: npm run release -- <patch|minor|major|X.Y.Z> [--local] [--dry-run]');
  const bump = positional[0];
  if (!BUMPS.has(bump) && !VERSION_PATTERN.test(bump)) throw new Error(`"${bump}" must be patch, minor, major or X.Y.Z.`);
  return { bump, local: flags.has('--local'), dryRun: flags.has('--dry-run') };
}

/**
 * Everything that would make this release fail or ship the wrong thing. Empty means go.
 * @param {{ provider?: string, local: boolean, platform: string, hasToken: boolean, dirty: string[],
 *   tagExists: boolean, workflowTracked: boolean, branch?: string, version: string }} facts
 * @returns {string[]}
 */
export function releaseProblems({ provider, local, platform, hasToken, dirty, tagExists, workflowTracked, branch, version }) {
  const problems = [];
  if (provider !== 'github' && provider !== 'generic') problems.push(`electron-builder.yml needs a publish provider of github or generic (found ${provider ?? 'none'}).`);
  if (tagExists) problems.push(`Tag v${version} already exists. Pick a newer version.`);
  const viaCi = provider === 'github' && !local;
  if (viaCi) {
    if (dirty.length) problems.push(`Commit or stash your changes first; the release is built from Git, so uncommitted files would not ship (${dirty.length} changed, e.g. ${dirty.slice(0, 3).join(', ')}).`);
    if (!branch) problems.push('Check out a branch first (HEAD is detached).');
    if (!workflowTracked) problems.push(`Commit and push ${RELEASE_WORKFLOW} first; it builds and publishes tagged releases.`);
  } else {
    if (platform !== 'win32') problems.push('The Windows installer must be built on Windows.');
    if (provider === 'github' && !hasToken) problems.push('Set GH_TOKEN to a GitHub token that can create releases (contents: write) to publish from this machine.');
  }
  return problems;
}

/** @param {string[]} args @param {{ allowFailure?: boolean }} [options] */
function git(args, { allowFailure = false } = {}) {
  try { return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
  catch (error) { if (allowFailure) return undefined; throw error; }
}

/** @param {string} command @param {string[]} args */
function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', windowsHide: true });
  if (result.status !== 0) throw new Error(`${[command, ...args].join(' ')} failed (exit ${result.status ?? result.error?.message}).`);
}

const PACKAGE_FILES = ['package.json', 'package-lock.json'];

/** Sets the version in package.json and package-lock.json and returns a function that undoes it. */
function writeVersion(version) {
  const originals = PACKAGE_FILES.map((file) => [file, readFileSync(join(root, file), 'utf8')]);
  for (const [file, text] of originals) {
    const data = JSON.parse(text);
    data.version = version;
    if (file === 'package-lock.json' && data.packages?.['']) data.packages[''].version = version;
    writeFileSync(join(root, file), `${JSON.stringify(data, null, 2)}\n`);
  }
  return () => { for (const [file, text] of originals) writeFileSync(join(root, file), text); };
}

function gatherFacts(version, local) {
  const yaml = readFileSync(join(root, 'electron-builder.yml'), 'utf8');
  const repoRoot = git(['rev-parse', '--show-toplevel']);
  const tag = `v${version}`;
  const remoteTag = git(['ls-remote', '--tags', 'origin', `refs/tags/${tag}`], { allowFailure: true });
  return {
    provider: publishProvider(yaml), local, platform: process.platform, hasToken: Boolean(process.env.GH_TOKEN),
    dirty: execFileSync('git', ['status', '--porcelain', '--', '.', resolve(repoRoot, '.github')], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean).map((line) => line.slice(3)),
    tagExists: Boolean(git(['rev-parse', '-q', '--verify', `refs/tags/${tag}`], { allowFailure: true })) || Boolean(remoteTag),
    workflowTracked: Boolean(git(['ls-files', '--', resolve(repoRoot, RELEASE_WORKFLOW)])),
    branch: git(['symbolic-ref', '--short', '-q', 'HEAD'], { allowFailure: true }) || undefined, version,
  };
}

async function main() {
  const { bump, local, dryRun } = parseReleaseArgs(process.argv.slice(2));
  const current = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  const version = nextVersion(current, bump);
  const facts = gatherFacts(version, local);
  const viaCi = facts.provider === 'github' && !local;
  console.log(`Release ${current} -> ${version} (${facts.provider ?? 'no'} feed, ${viaCi ? 'built by GitHub Actions' : 'built on this machine'})`);
  const problems = releaseProblems(facts);
  if (problems.length) throw new Error(`Cannot release yet:\n  - ${problems.join('\n  - ')}`);
  if (dryRun) { console.log('Dry run: all checks passed. Nothing was changed.'); return; }

  const undo = writeVersion(version);
  if (viaCi) {
    try {
      git(['add', '--', ...PACKAGE_FILES]);
      git(['commit', '-m', `chore: release v${version}`, '--', ...PACKAGE_FILES]);
    } catch (error) { undo(); throw error; }
    git(['tag', '-a', `v${version}`, '-m', `Waystation ${version}`]);
    run('git', ['push', 'origin', 'HEAD']);
    run('git', ['push', 'origin', `v${version}`]);
    console.log(`Pushed v${version}. Watch the "Release desktop app" workflow on GitHub; installed apps update once it publishes.`);
    return;
  }
  try { run(process.execPath, [join(root, 'scripts', 'package-desktop.mjs'), ...(facts.provider === 'github' ? ['--publish'] : [])]); }
  catch (error) { undo(); throw error; }
  if (facts.provider === 'github') console.log(`Published v${version} to GitHub Releases. Commit the version bump: git commit -m "chore: release v${version}" -- package.json package-lock.json`);
  else console.log(`Built ${version}. Upload these files from release/ to your update feed URL (latest.yml last):\n  Waystation-Setup-${version}.exe\n  Waystation-Setup-${version}.exe.blockmap\n  latest.yml\nThen commit the version bump.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(`Release failed: ${error.message}`); process.exitCode = 1; });
}
