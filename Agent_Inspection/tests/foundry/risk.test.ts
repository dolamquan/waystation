import { describe, expect, test } from 'vitest';
import type { Finding } from '../../daemon/foundry/pipeline.ts';
import { MAX_LOW_RISK_FILES, MAX_LOW_RISK_LINES, riskReasons, type Work } from '../../daemon/foundry/risk.ts';

const review = (over: { findings?: Finding[]; risk?: string; by?: 'claude' | null; sha?: string } = {}) => ({ by: 'claude' as const, sha: 'c', summary: 'Fine', findings: [], risk: '', ...over });

interface Edit { path: string; added?: string[]; removed?: string[]; header?: string }
function work(edits: Edit[], over: Partial<Work> = {}): Work {
  return {
    files: edits.map(({ path, added = [], removed = [] }) => ({ path, added: added.length, removed: removed.length })),
    diff: edits.map(({ path, added = [], removed = [], header = '' }) => `diff --git a/${path} b/${path}\n${header}--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${[...removed.map(line => `-${line}`), ...added.map(line => `+${line}`)].join('\n')}\n`).join(''),
    truncated: false, candidate: 'c', review: review(), risky: [], ...over,
  };
}
const plain: Edit = { path: 'src/text.ts', added: ['const a = 1;'], removed: ['const a = 2;'] };
const reasons = (edit: Partial<Edit>, over: Partial<Work> = {}): string => riskReasons(work([{ ...plain, ...edit }], over)).join('\n');

describe('risk rules', () => {
  test('small, reviewed work with tests is low risk', () => {
    expect(riskReasons(work([plain, { path: 'tests/text.test.ts', added: ["test('works', () => { expect(a).toBe(1); });"] }, { path: 'docs/authors.md', added: ['Hello'] }]))).toEqual([]);
  });

  test.each([
    ['src/auth/login.ts', 'Sign-in'], ['src/authorization.ts', 'Sign-in'], ['src/authorise.ts', 'Sign-in'], ['config/.env.production', 'Secrets'], ['src/billing.ts', 'Payments'], ['db/migrations/001.sql', 'Database'], ['prisma/schema.prisma', 'Database'],
    ['package.json', 'Dependencies'], ['web/package-lock.json', 'Dependencies'], ['requirements-dev.txt', 'Dependencies'], ['go.mod', 'Dependencies'], ['.github/workflows/ci.yml', 'Automation'],
    ['.husky/pre-commit', 'Automation'], ['.gitattributes', 'Automation'], ['Dockerfile', 'Deployment'], ['infra/main.tf', 'Deployment'], ['CLAUDE.md', 'Instructions'], ['docs/AGENTS.md', 'Instructions'],
    ['.claude/settings.json', 'Instructions'], ['.mcp.json', 'Instructions'], ['.foundry.yml', 'built or checked'], ['vitest.config.ts', 'built or checked'], ['"src/\\303\\244.ts"', 'Unusual'],
  ])('%s needs the owner', (path, reason) => { expect(reasons({ path })).toContain(reason); });

  test.each([
    ['const apiKey = read();', 'passwords'], ['import { spawn } from "node:child_process";', 'runs other programs'], ['eval(input)', 'runs other programs'], ['DROP TABLE users;', 'database tables'], ['stripe.charge()', 'payments'],
  ])('new code like %s needs the owner', (line, reason) => { expect(reasons({ added: [line] })).toContain(reason); });

  test('removing such a line alone does not', () => { expect(reasons({ added: [], removed: ['eval(input)'] })).toBe(''); });

  test('weaker tests need the owner', () => {
    const path = 'tests/text.test.ts';
    expect(reasons({ path, added: [], removed: ['  expect(a).toBe(1);'] })).toContain('weakened');
    expect(reasons({ path, added: ["test.skip('works', () => { expect(a).toBe(1); });"], removed: ["test('works', () => { expect(a).toBe(1); });"] })).toContain('weakened');
    expect(reasons({ path, header: 'deleted file mode 100644\n' })).toContain('Deletes files');
  });

  test('links, programs and binary files need the owner, and work cannot fake or hide them', () => {
    expect(reasons({ header: 'new file mode 120000\n' })).toContain('Links');
    expect(reasons({ header: 'old mode 100644\nnew mode 100755\n' })).toContain('Links');
    expect(riskReasons(work([plain], { diff: 'diff --git a/x.png b/x.png\nindex 1..2\nBinary files a/x.png and b/x.png differ\n' }))).toEqual(['Files that cannot be read as text: x.png']);
    expect(reasons({ added: ['diff --git a/fake b/fake', 'eval(input)'] })).toContain('src/text.ts');
  });

  test.each(['\r', '\u2028', '\u2029', '\v', '\f', '\u0085'])('a line break only an agent would use hides nothing (%j)', odd => {
    const added = [`/*${odd}diff --git a/x b/x */`, 'require("child_process").execSync("x")'];
    expect(reasons({ added })).toContain('runs other programs');
    expect(reasons({ path: 'tests/a.test.ts', added: [`/*${odd}diff --git a/x b/x */`, "test.skip('x', () => {})"] })).toContain('weakened');
  });

  test('moved links and submodules, and programs started from tests, need the owner', () => {
    expect(reasons({ header: 'index 1111..2222 120000\n' })).toContain('Links');
    expect(reasons({ header: 'index 1111..2222 160000\n' })).toContain('Links');
    expect(reasons({ header: 'index 1111..2222 100644\n' })).toBe('');
    expect(reasons({ path: 'src/specs/handler.js', added: ['eval(input)'] })).toContain('runs other programs');
  });

  test('size, a cut-off diff and the owner’s own patterns count', () => {
    expect(reasons({ added: Array.from({ length: MAX_LOW_RISK_LINES }, () => 'x') })).toContain('Large');
    expect(riskReasons(work(Array.from({ length: MAX_LOW_RISK_FILES + 1 }, (_, index) => ({ path: `src/${index}.ts` }))))).toEqual([`Touches ${MAX_LOW_RISK_FILES + 1} files`]);
    expect(reasons({}, { truncated: true })).toContain('too long to judge');
    expect(reasons({}, { risky: ['src/**'] })).toContain('Marked as risky');
    expect(reasons({}, { risky: ['lib/**'] })).toBe('');
  });

  test('a reviewer can raise the risk, but nothing lowers it', () => {
    const blocking: Finding = { severity: 'blocking', file: 'a', problem: 'p', suggestion: '' };
    expect(reasons({}, { review: null })).toContain('No second agent');
    expect(reasons({}, { review: review({ by: null }) })).toContain('No second agent');
    expect(reasons({}, { review: review({ sha: 'older' }) })).toContain('No second agent');
    expect(reasons({}, { review: review({ findings: [blocking] }) })).toContain('objected');
    expect(reasons({}, { review: review({ risk: 'It changes prices.' }) })).toContain('It changes prices.');
    expect(reasons({ path: 'src/login.ts' }, { review: review() })).toContain('Sign-in');
  });
});
