import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ARCHITECT_SCREEN_GUIDE } from '../daemon/architecture/screenGuide.ts';
import { architectureInstructions } from '../daemon/architecture/store.ts';
import { MAX_INSTRUCTIONS_CHARS } from '../daemon/ops/templates.ts';
import { ADVANCED_SECTIONS } from '../web/src/components/architecture/sections.ts';

const UI = join(import.meta.dirname, '../web/src/components/architecture');
const source = readdirSync(UI).filter(name => /\.tsx?$/.test(name)).map(name => readFileSync(join(UI, name), 'utf8')).join('\n');
/** Labels the guide tells the architect to quote: everything in double quotes. */
const labels = [...new Set([...ARCHITECT_SCREEN_GUIDE.matchAll(/"([^"]+)"/g)].map(match => match[1]!))];
/** A label as the operator sees it: JSX text or a string literal, not part of a longer phrase. */
const isShown = (label: string) => {
  const text = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`[>}'"\`]\\s*${text}\\s*[<{'"\`]`).test(source);
};

describe('architect screen guide', () => {
  it('reaches the architect and fits the managed instruction limit', () => {
    const instructions = architectureInstructions('a4ee1125-6b99-4cda-8bda-d9e177427038');
    expect(instructions).toContain(ARCHITECT_SCREEN_GUIDE);
    expect(instructions.length).toBeLessThanOrEqual(MAX_INSTRUCTIONS_CHARS);
  });
  it.each(labels)('names a control that exists on screen: %s', label => { expect(isShown(label)).toBe(true); });
  it('does not accept an invented control', () => {
    expect(labels.length).toBeGreaterThan(20);
    expect(isShown('Deployment tab')).toBe(false);
  });
  it('says which sections are hidden until advanced is on', () => {
    const line = ARCHITECT_SCREEN_GUIDE.split('\n').find(text => text.includes('"Show advanced"'))!;
    const view = readFileSync(join(UI, 'ArchitectureView.tsx'), 'utf8');
    for (const key of ADVANCED_SECTIONS) expect(line).toContain(`"${view.match(new RegExp(`\\['${key}', '([^']+)'\\]`))![1]}"`);
  });
});
