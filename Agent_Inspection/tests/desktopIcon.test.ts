import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { appIconPath, encodeIco, ICO_SIZES } from '../desktop/icon.mjs';
import { DESKTOP_APP_ID, desktopIdentity, SOURCE_APP_ID } from '../desktop/notifications.mjs';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const fakePng = (marker: number) => Buffer.from([...PNG_SIGNATURE, marker]);
const projectRoot = resolve(__dirname, '..');

function readEntries(ico: Buffer) {
  return Array.from({ length: ico.readUInt16LE(4) }, (_, index) => {
    const offset = 6 + 16 * index;
    return { width: ico[offset] || 256, height: ico[offset + 1] || 256, bytes: ico.readUInt32LE(offset + 8), at: ico.readUInt32LE(offset + 12) };
  });
}

describe('encodeIco', () => {
  it('writes a valid icon directory with sizes in ascending order and 256 stored as 0', () => {
    const ico = encodeIco([{ size: 256, png: fakePng(3) }, { size: 16, png: fakePng(1) }, { size: 32, png: fakePng(2) }]);
    expect([ico.readUInt16LE(0), ico.readUInt16LE(2), ico.readUInt16LE(4)]).toEqual([0, 1, 3]);
    expect(ico[6 + 32]).toBe(0);
    const entries = readEntries(ico);
    expect(entries.map((entry) => entry.width)).toEqual([16, 32, 256]);
    expect(entries.map((entry) => ico[entry.at + entry.bytes - 1])).toEqual([1, 2, 3]);
    expect(entries.at(-1)!.at + entries.at(-1)!.bytes).toBe(ico.length);
  });

  it('rejects missing, duplicate, oversized and non-PNG images', () => {
    expect(() => encodeIco([])).toThrow('at least one image');
    expect(() => encodeIco([{ size: 16, png: fakePng(1) }, { size: 16, png: fakePng(2) }])).toThrow('unique');
    expect(() => encodeIco([{ size: 512, png: fakePng(1) }])).toThrow('1–256');
    expect(() => encodeIco([{ size: 16, png: Buffer.from('not a png') }])).toThrow('not a PNG');
  });
});

describe('desktop identity', () => {
  it('keeps a source checkout off the installed app identity and gives its shortcut the Waystation icon', () => {
    const identity = desktopIdentity({ packaged: false, execPath: 'C:\\repo\\node_modules\\electron\\dist\\electron.exe', projectRoot: 'C:\\repo' });
    expect(identity).toEqual({ appUserModelId: SOURCE_APP_ID, shortcutName: 'Waystation (source).lnk', iconPath: join('C:\\repo', 'desktop', 'assets', 'waystation.ico') });
    expect(identity.appUserModelId).not.toBe(DESKTOP_APP_ID);
  });

  it('uses the installer identity and the branded exe icon when packaged', () => {
    const execPath = 'C:\\Programs\\Waystation\\Waystation.exe';
    expect(desktopIdentity({ packaged: true, execPath, projectRoot: 'ignored' })).toEqual({ appUserModelId: DESKTOP_APP_ID, shortcutName: 'Waystation.lnk', iconPath: execPath });
  });

  it('matches the electron-builder appId', () => {
    const config = readFileSync(join(projectRoot, 'electron-builder.yml'), 'utf8');
    expect(config.match(/^appId:\s*(\S+)\s*$/m)?.[1]).toBe(DESKTOP_APP_ID);
  });
});

describe('shipped app icon', () => {
  it('is a multi-resolution .ico inside desktop/, which the installer packages', () => {
    const path = appIconPath(projectRoot);
    expect(existsSync(path)).toBe(true);
    const ico = readFileSync(path);
    const entries = readEntries(ico);
    expect(entries.map((entry) => entry.width)).toEqual([...ICO_SIZES]);
    for (const entry of entries) {
      expect(entry.height).toBe(entry.width);
      expect([...ico.subarray(entry.at, entry.at + 8)]).toEqual(PNG_SIGNATURE);
    }
  });
});
