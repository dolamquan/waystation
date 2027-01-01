import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { ConfigError, foundryHome, loadConfig, parseRepoRules, remoteOf, repoConfig } from '../../daemon/foundry/config.ts';
import { TicketFileError, parseTicketFile } from '../../daemon/foundry/ticketFile.ts';
import { tempDir } from './helpers.ts';

const load = (text: string): ReturnType<typeof loadConfig> => {
  const home = tempDir();
  writeFileSync(join(home, 'config.yml'), text);
  return loadConfig(home);
};

describe('config', () => {
  test('fills in defaults', () => {
    const config = load('repos: [{ name: me/pilot }]');
    expect(config).toMatchObject({ builders: ['codex', 'claude'], limits: { buildMinutes: 45 } });
    expect(remoteOf(repoConfig(config, 'me/pilot'))).toBe('https://github.com/me/pilot.git');
  });

  test.each([[''], ['repos:\n#  - name: me/pilot\n']])('no repos yet is valid', text => expect(load(text).repos).toEqual([]));

  test.each([
    ['unknown keys', 'repoz: []'],
    ['a repo name that is not owner/name', 'repos: [{ name: ../../etc }]'],
    ['a remote that looks like a git option', 'repos: [{ name: a/b, remote: --upload-pack=evil }]'],
    ['a branch that looks like a git option', 'repos: [{ name: a/b, base: --force }]'],
    ['a branch-only repo without a remote', 'repos: [{ name: a/b, publish: branch }]'],
    ['broken YAML', 'repos: ['],
  ])('rejects %s', (_label, text) => expect(() => load(text)).toThrow(ConfigError));

  test('explains a missing file and an unlisted repo', () => {
    expect(() => loadConfig(tempDir())).toThrow(/foundry init/);
    expect(() => repoConfig(load(''), 'a/b')).toThrow(/not listed/);
  });

  test('FOUNDRY_HOME wins over the default', () => {
    expect(foundryHome({ FOUNDRY_HOME: '/x' })).toBe('/x');
    expect(foundryHome({})).toMatch(/\.foundry$/);
  });
});

describe('repo rules', () => {
  test('needs at least one check', () => {
    expect(parseRepoRules('checks: [{ name: t, run: npm test }]').checks).toHaveLength(1);
    expect(() => parseRepoRules('checks: []')).toThrow(ConfigError);
    expect(() => parseRepoRules('')).toThrow(ConfigError);
  });
});

describe('ticket files', () => {
  const good = 'repo: me/pilot\ntitle: Greet\nbody: Say hi\nacceptance: [prints hi]\n';
  test('reads a ticket', () => expect(parseTicketFile(good, 't.yml')).toMatchObject({ title: 'Greet', acceptance: ['prints hi'] }));
  test.each([['no acceptance criteria', good.replace('[prints hi]', '[]')], ['extra keys', `${good}auto: true\n`], ['broken YAML', 'a: [']])(
    'rejects %s', (_label, text) => expect(() => parseTicketFile(text, 't.yml')).toThrow(TicketFileError));
});
