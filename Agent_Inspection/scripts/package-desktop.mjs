#!/usr/bin/env node
// Builds the Waystation Windows installer into release/.
//   npm run dist:win       build an installer locally (never uploads)
//   npm run dist:publish   build and upload to GitHub Releases (needs GH_TOKEN; used by CI)
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchNode } from './fetch-node.mjs';
import { buildTsnet } from './build-tsnet.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const publish = process.argv.includes('--publish');

/** @param {string} command @param {string[]} args @param {NodeJS.ProcessEnv} [env] */
function run(command, args, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, env, stdio: 'inherit', windowsHide: true });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve(undefined) : reject(new Error(`${args[0] ?? command} exited with code ${code}`))));
  });
}

async function main() {
  if (process.platform !== 'win32') throw new Error('The Windows installer must be built on Windows.');
  if (publish && !process.env.GH_TOKEN) throw new Error('Set GH_TOKEN to publish a release.');

  console.log('1/5 Building the interface…');
  await run(process.execPath, [join(root, 'node_modules', 'vite', 'bin', 'vite.js'), 'build']);

  console.log('2/5 Preparing the bundled Node runtime…');
  await fetchNode();

  console.log('3/5 Building the built-in Tailscale helper…');
  await buildTsnet();

  if (!existsSync(join(root, 'build', 'icon.png')) || !existsSync(join(root, 'desktop', 'assets', 'waystation.ico'))) {
    console.log('4/5 Rendering the app icon…');
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    await run(/** @type {string} */ (require('electron')), [join(root, 'scripts', 'render-icon.mjs')], env);
  } else console.log('4/5 App icon is ready.');

  console.log(`5/5 Packaging the installer${publish ? ' and publishing it' : ''}…`);
  const builder = join(root, 'node_modules', 'electron-builder', 'cli.js');
  await run(process.execPath, [builder, '--win', '--x64', '--config', 'electron-builder.yml', '--publish', publish ? 'always' : 'never']);
  console.log('Done. The installer is in release/.');
}

main().catch((error) => { console.error(`Packaging failed: ${error.message}`); process.exitCode = 1; });
