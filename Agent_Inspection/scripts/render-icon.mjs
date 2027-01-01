// Renders the Waystation mark (web/public/waystation-mark.svg) into every icon the desktop app uses:
//   build/icon.png                 512x512; electron-builder (win.icon) turns it into the exe, installer and shortcut icon
//   desktop/assets/waystation.ico  16-256px .ico shipped with the app for the window, taskbar, Alt+Tab, tray and source shortcut
// Usage: npx electron scripts/render-icon.mjs   (npm run desktop:icon)
import { app, BrowserWindow } from 'electron';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appIconPath, encodeIco, ICO_SIZES } from '../desktop/icon.mjs';

const SIZE = 512;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const svg = readFileSync(join(root, 'web', 'public', 'waystation-mark.svg'), 'utf8');
const page = `<!doctype html><html><head><style>html,body{margin:0;background:transparent;overflow:hidden}svg{display:block;width:${SIZE}px;height:${SIZE}px}</style></head><body>${svg}</body></html>`;

async function captureMark() {
  const window = new BrowserWindow({
    width: SIZE, height: SIZE, show: false, frame: false, transparent: true, useContentSize: true,
    webPreferences: { offscreen: true, javascript: false, sandbox: true },
  });
  window.webContents.setZoomFactor(1);
  await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`);
  const image = await window.webContents.capturePage({ x: 0, y: 0, width: SIZE, height: SIZE });
  window.destroy();
  if (image.isEmpty()) throw new Error('The captured icon was empty.');
  return image.resize({ width: SIZE, height: SIZE, quality: 'best' });
}

function writeFile(path, bytes) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  console.log(`Wrote ${path.slice(root.length + 1)}`);
}

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const mark = await captureMark();
  const ico = encodeIco(ICO_SIZES.map((size) => ({ size, png: mark.resize({ width: size, height: size, quality: 'best' }).toPNG() })));
  writeFile(join(root, 'build', 'icon.png'), mark.toPNG());
  writeFile(appIconPath(root), ico);
  app.quit();
}).catch((error) => { console.error('Icon render failed:', error.message); app.exit(1); });
