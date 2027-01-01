import { join } from 'node:path';

/** Sizes Windows asks for across title bars, the taskbar, Alt+Tab, Explorer and Start (100%–300% scaling). */
export const ICO_SIZES = Object.freeze([16, 20, 24, 32, 40, 48, 64, 128, 256]);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const HEADER_BYTES = 6;
const ENTRY_BYTES = 16;
const MAX_ICO_SIZE = 256;

/**
 * The Waystation mark as a multi-resolution .ico. It ships inside desktop/ (packaged with the app),
 * so source runs and installed builds load the same file for the window, taskbar and tray.
 * @param {string} projectRoot
 */
export function appIconPath(projectRoot) {
  return join(projectRoot, 'desktop', 'assets', 'waystation.ico');
}

/**
 * Packs square PNG images into one Windows .ico (PNG-compressed entries, Windows Vista and later).
 * @param {Array<{ size: number, png: Buffer }>} images
 * @returns {Buffer}
 */
export function encodeIco(images) {
  if (!Array.isArray(images) || images.length === 0) throw new Error('An icon needs at least one image.');
  const sorted = [...images].sort((a, b) => a.size - b.size);
  for (const image of sorted) validateImage(image);
  if (new Set(sorted.map((image) => image.size)).size !== sorted.length) throw new Error('Icon sizes must be unique.');

  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(sorted.length, 4);

  let offset = HEADER_BYTES + ENTRY_BYTES * sorted.length;
  const entries = sorted.map(({ size, png }) => {
    const entry = Buffer.alloc(ENTRY_BYTES);
    const dimension = size === MAX_ICO_SIZE ? 0 : size; // 0 means 256 in the ICO format.
    entry.writeUInt8(dimension, 0);
    entry.writeUInt8(dimension, 1);
    entry.writeUInt8(0, 2); // no palette
    entry.writeUInt8(0, 3); // reserved
    entry.writeUInt16LE(1, 4); // colour planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += png.length;
    return entry;
  });
  return Buffer.concat([header, ...entries, ...sorted.map((image) => image.png)]);
}

function validateImage(image) {
  const size = image?.size;
  if (!Number.isInteger(size) || size < 1 || size > MAX_ICO_SIZE) throw new Error(`Icon size must be 1–${MAX_ICO_SIZE} pixels, got ${size}.`);
  if (!Buffer.isBuffer(image.png) || !image.png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new Error(`The ${size}px icon image is not a PNG.`);
  }
}
