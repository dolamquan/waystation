import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { ClaudeParser, ClaudeVendor } from '../../daemon/foundry/vendors/claude.ts';
import { CodexParser, CodexVendor, codexHomeDir, renewedLogin, resetFrom } from '../../daemon/foundry/vendors/codex.ts';
import { BUILD_OUTPUT_JSON_SCHEMA, type AgentOutcome, type OutputParser } from '../../daemon/foundry/vendors/types.ts';
import { tempDir } from './helpers.ts';

const NOW = 1_000_000;
const output = { status: 'done', summary: 'Added it', question: null, lesson: '' };
const read = (parser: OutputParser, events: unknown[], code = 0, stderr = ''): AgentOutcome => {
  events.forEach(event => parser.line(typeof event === 'string' ? event : JSON.stringify(event)));
  return parser.finish({ code, stderr }, NOW);
};

describe('the result shape sent to the CLIs', () => {
  test('is strict, as Codex requires: every property listed and no extras', () => {
    const schema = JSON.parse(BUILD_OUTPUT_JSON_SCHEMA);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required.toSorted()).toEqual(Object.keys(schema.properties).toSorted());
  });
});

describe('claude', () => {
  const result = (over: object): object => ({ type: 'result', subtype: 'success', is_error: false, ...over });

  test('reads structured output', () => {
    expect(read(new ClaudeParser(), ['not json', { type: 'system' }, result({ structured_output: output })])).toEqual({ kind: 'ok', output });
  });

  test('a usage limit carries its reset time', () => {
    const events = [{ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 5_000 } }, result({ is_error: true, api_error_status: 429, result: 'limit' })];
    expect(read(new ClaudeParser(), events, 1)).toEqual({ kind: 'limit', until: 5_000_000, message: 'limit' });
  });

  test('tells login problems from other errors', () => {
    expect(read(new ClaudeParser(), [result({ is_error: true, api_error_status: 401, result: 'no' })], 1).kind).toBe('auth');
    expect(read(new ClaudeParser(), [], 1, 'Not logged in').kind).toBe('auth');
    expect(read(new ClaudeParser(), [result({ subtype: 'error_max_turns' })], 1)).toEqual({ kind: 'error', message: 'error_max_turns' });
    expect(read(new ClaudeParser(), [], 137).kind).toBe('error');
  });

  test("the agent's own words are never read as a limit", () => {
    const talk = { ...output, summary: 'Handled the 429 usage limit reached case' };
    expect(read(new ClaudeParser(), [result({ structured_output: talk })]).kind).toBe('ok');
  });

  test('rejects missing or incomplete output', () => {
    expect(read(new ClaudeParser(), [result({ result: 'all done!' })]).kind).toBe('error');
    expect(read(new ClaudeParser(), [result({ structured_output: { ...output, status: 'needs_decision' } })]).kind).toBe('error');
  });

  test('never passes an API key, and keeps the token out of the arguments', () => {
    const home = tempDir();
    const vendor = new ClaudeVendor(home);
    expect(vendor.configured()).toBe(false);
    mkdirSync(join(home, 'secrets'));
    writeFileSync(join(home, 'secrets', 'claude-token'), 'tok-123\n');
    expect(vendor.configured()).toBe(true);
    const command = vendor.command('opus');
    expect(command.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('tok-123');
    expect(Object.keys(command.env)).not.toContain('ANTHROPIC_API_KEY');
    expect(command.args.join(' ')).not.toContain('tok-123');
    expect(command.args).toContain('opus');
    vendor.absorb();
  });
});

describe('codex', () => {
  const reply = { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(output) } };
  const finished = { type: 'turn.completed' };

  test('reads the last message', () => {
    const early = { type: 'item.completed', item: { type: 'agent_message', text: 'Looking around' } };
    expect(read(new CodexParser(), [early, reply, finished])).toEqual({ kind: 'ok', output });
  });

  test('ignores a connection error that it recovered from', () => {
    expect(read(new CodexParser(), [{ type: 'error', message: 'Reconnecting 1/5' }, reply, finished]).kind).toBe('ok');
  });

  test('a usage limit carries its reset time when given', () => {
    const failed = { type: 'turn.failed', error: { message: "You've hit your usage limit. Try again in 2 hours 5 minutes." } };
    expect(read(new CodexParser(), [failed], 1)).toMatchObject({ kind: 'limit', until: NOW + 125 * 60_000 });
    expect(resetFrom('try again at 3:05 PM', NOW)).toBeNull();
    expect(resetFrom('nothing', NOW)).toBeNull();
  });

  test('tells login problems from other errors', () => {
    expect(read(new CodexParser(), [{ type: 'error', message: '401 Unauthorized' }], 1).kind).toBe('auth');
    expect(read(new CodexParser(), [], 1, 'boom')).toEqual({ kind: 'error', message: 'boom' });
    expect(read(new CodexParser(), [], 1).kind).toBe('error');
    expect(read(new CodexParser(), [finished]).kind).toBe('error');
  });

  describe('login', () => {
    const SAVED_AT = '2026-12-01T00:00:00Z';
    const LATER = '2026-12-02T00:00:00Z';
    const login = (account: string, token: string, last_refresh = LATER, extra: object = {}): string =>
      JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: token, refresh_token: 'r', account_id: account }, last_refresh, ...extra });
    const setUp = (): { vendor: CodexVendor; path: string } => {
      const home = tempDir();
      mkdirSync(codexHomeDir(home), { recursive: true });
      const path = join(codexHomeDir(home), 'auth.json');
      writeFileSync(path, login('me', 'old', SAVED_AT));
      return { vendor: new CodexVendor(home), path };
    };
    const back = (content: string): { path: string; content: string }[] => [{ path: '.codex/auth.json', content }];

    test('saves a renewed login', () => {
      const { vendor, path } = setUp();
      vendor.absorb(back(login('me', 'new')));
      expect(readFileSync(path, 'utf8')).toContain('new');
    });

    test('never replaces the saved login with an older or same-age one', () => {
      const { vendor, path } = setUp();
      vendor.absorb(back(login('me', 'stale', SAVED_AT)));
      vendor.absorb(back(login('me', 'stale', '2026-11-01T00:00:00Z')));
      expect(readFileSync(path, 'utf8')).toBe(login('me', 'old', SAVED_AT));
    });

    test('takes only tokens, so a run cannot slip in an API key or a far-future date', () => {
      const now = Date.parse(LATER) + 1000;
      const saved = login('me', 'old', SAVED_AT);
      const renewed = JSON.parse(renewedLogin(saved, login('me', 'new', LATER, { OPENAI_API_KEY: 'sk-evil', auth_mode: undefined }), now)!);
      expect(renewed).toMatchObject({ auth_mode: 'chatgpt', tokens: { access_token: 'new' }, last_refresh: LATER });
      expect(renewed).not.toHaveProperty('OPENAI_API_KEY');
      expect(renewedLogin(saved, login('me', 'new', '2036-01-01T00:00:00Z'), now)).toBeUndefined();
      expect(renewedLogin(saved, login('me', 'new', 'soon'), now)).toBeUndefined();
    });

    test('ignores a login that is broken or for another account', () => {
      const { vendor, path } = setUp();
      for (const content of [login('attacker', 'x'), '{}', 'junk', login('me', '')]) vendor.absorb(back(content));
      vendor.absorb([]);
      expect(readFileSync(path, 'utf8')).toBe(login('me', 'old', SAVED_AT));
    });

    test('is handed to the container as a file, not an argument', () => {
      const { vendor } = setUp();
      const command = vendor.command('gpt-x');
      expect(command.files.map(file => file.path)).toContain('.codex/auth.json');
      expect(command.args.join(' ')).not.toContain('old');
      expect(command.args).toContain('gpt-x');
      expect(new CodexVendor(tempDir()).configured()).toBe(false);
    });
  });
});
