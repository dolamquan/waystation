import { describe, expect, it } from 'vitest';
import { clipboardActionFor, isAgentShiftEnter, openableLink } from '../web/src/components/consoles/terminalKeys.ts';

const key = (key: string, mods: Partial<{ ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }> = {}) =>
  ({ key, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods });

describe('clipboardActionFor', () => {
  it('copies with Ctrl+C only while text is selected, so Ctrl+C still interrupts otherwise', () => {
    expect(clipboardActionFor(key('c', { ctrlKey: true }), true)).toBe('copy');
    expect(clipboardActionFor(key('c', { ctrlKey: true }), false)).toBeUndefined();
  });

  it('always copies with Ctrl+Shift+C and Cmd+C', () => {
    expect(clipboardActionFor(key('C', { ctrlKey: true, shiftKey: true }), false)).toBe('copy');
    expect(clipboardActionFor(key('c', { metaKey: true }), false)).toBe('copy');
  });

  it('pastes with Ctrl+V, Ctrl+Shift+V and Cmd+V', () => {
    expect(clipboardActionFor(key('v', { ctrlKey: true }), false)).toBe('paste');
    expect(clipboardActionFor(key('V', { ctrlKey: true, shiftKey: true }), false)).toBe('paste');
    expect(clipboardActionFor(key('v', { metaKey: true }), false)).toBe('paste');
  });

  it('leaves other keys to the terminal', () => {
    expect(clipboardActionFor(key('c'), true)).toBeUndefined();
    expect(clipboardActionFor(key('v'), false)).toBeUndefined();
    expect(clipboardActionFor(key('c', { ctrlKey: true, altKey: true }), true)).toBeUndefined();
    expect(clipboardActionFor(key('x', { ctrlKey: true }), true)).toBeUndefined();
  });
});

describe('openableLink', () => {
  it('opens plain web addresses', () => {
    expect(openableLink('https://example.com/docs?q=1')).toBe('https://example.com/docs?q=1');
    expect(openableLink('http://localhost:3000')).toBe('http://localhost:3000/');
  });

  it.each(['javascript:alert(1)', 'file:///C:/secret.txt', 'https://user:pass@example.com', 'not a url', 'x'.repeat(9000)])('refuses %s', (uri) => {
    expect(openableLink(uri)).toBeUndefined();
  });
});

describe('isAgentShiftEnter', () => {
  it('still applies only to agent consoles', () => {
    expect(isAgentShiftEnter(key('Enter', { shiftKey: true }), 'claude')).toBe(true);
    expect(isAgentShiftEnter(key('Enter', { shiftKey: true }), 'shell')).toBe(false);
  });
});
