import { posix } from 'node:path';
import { INSTRUCTIONS } from './git.ts';
import { blockingFindings, type Review } from './pipeline.ts';

/** Decides from the actual diff what the owner must look at before it is merged. Side-effect free. */

export const MAX_LOW_RISK_LINES = 400;
export const MAX_LOW_RISK_FILES = 25;
const MAX_NAMED = 3;

export interface Changed { readonly path: string; readonly added: number; readonly removed: number }
export interface Work {
  readonly files: readonly Changed[];
  readonly diff: string;
  /** The diff was cut off, so not all of it could be judged. */
  readonly truncated: boolean;
  readonly candidate: string;
  readonly review: Review | null;
  /** Extra patterns from the owner's config. */
  readonly risky: readonly string[];
}

const PATHS: readonly (readonly [string, RegExp])[] = [
  ['Sign-in, permissions or encryption', /auth(?!or(?!i[sz]))|login|log-?out|sign-?in|sign-?up|passw|permission|session|oauth|jwt|crypt|csrf|cors/i],
  ['Secrets', /(?:^|\/)\.env|secret|credential|\.(?:pem|key|p12|pfx)$/i],
  ['Payments', /payment|billing|checkout|invoice|stripe|paypal|subscription/i],
  ['Database structure', /migrat|(?:^|\/)schema\b|\.sql$|(?:^|\/)prisma\//i],
  ['Dependencies', /(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-[^/]*\.yaml|bun\.lockb?|requirements[^/]*\.txt|constraints[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(?:\.lock)?|setup\.(?:py|cfg)|Cargo\.(?:toml|lock)|go\.(?:mod|sum|work)|Gemfile(?:\.lock)?|composer\.(?:json|lock)|pom\.xml|[^/]*\.gradle(?:\.kts)?|[^/]*\.csproj|\.npmrc|\.yarnrc(?:\.yml)?)$/i],
  ['Automation that runs by itself', /^\.github\/|\.gitlab-ci|^\.circleci\/|(?:^|\/)Jenkinsfile|azure-pipelines|^\.husky\/|\.pre-commit|(?:^|\/)\.git(?:attributes|modules)$/i],
  ['Deployment', /(?:^|\/)(?:Dockerfile|docker-compose|compose\.ya?ml|Procfile|vercel\.json|netlify\.toml|fly\.toml|wrangler\.|serverless\.)|\.tf(?:vars)?$|(?:^|\/)(?:deploy|deployment|k8s|helm|terraform|infra)\//i],
  ['How the repo is built or checked', /(?:^|\/)(?:Makefile|(?:vitest|jest|playwright|vite|webpack|rollup|babel|eslint|tsconfig|tox|pytest|conftest|\.eslintrc|\.babelrc)[^/]*|\.foundry\.yml)$/i],
];
const AGENT_FILES = /(?:^|\/)(?:\.mcp\.json|\.cursor(?:rules|\/)|copilot-instructions\.md)/i;

/** Code to look for. The last value says whether it also counts in tests, which run on your machine and in the repo's own checks. */
const ADDED: readonly (readonly [string, RegExp, boolean])[] = [
  ['handles passwords, keys or tokens', /passw(?:or)?d|secret|api[_-]?key|(?:access|auth|refresh|bearer)[_-]?token|private[_-]?key/i, true],
  ['deals with payments', /stripe|paypal|credit[_ -]?card/i, false],
  ['runs other programs or generated code', /child_process|\bexec(?:Sync|File|FileSync)?\s*\(|\bspawn(?:Sync)?\s*\(|\beval\s*\(|new Function\s*\(|subprocess|os\.system|dangerouslySetInnerHTML/, true],
  ['changes database tables', /\b(?:drop|alter|truncate)\s+table\b/i, false],
];

const IS_TEST = /(?:^|\/)(?:tests?|__tests__|specs?|e2e)\/|[._-](?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]+$/i;
const ASSERTION = /\bassert|\bexpect\b|\bshould\b|\b(?:it|test)\s*\(|\bdef test_|\bfunc Test/;
const SKIPPED = /\.(?:skip|only|todo|fails)\b|\bx(?:it|test|describe)\s*\(|\.mark\.(?:skip|xfail)|@(?:Ignore|Disabled)\b|\bt\.Skip/;

interface Section { readonly path: string; readonly header: readonly string[]; readonly added: readonly string[]; readonly removed: readonly string[] }

/**
 * Lines of content always start with a space, "+" or "-", so work cannot fake the headers. Only "\n" ends a line here:
 * `^` with the m flag would also match after characters an agent can put in the middle of one.
 */
function sections(diff: string): Section[] {
  return diff.split(/(?:^|\n)diff --git /).slice(1).map(text => {
    const lines = text.split('\n');
    const start = lines.findIndex(line => line.startsWith('@@'));
    const header = lines.slice(0, start < 0 ? undefined : start);
    const body = start < 0 ? [] : lines.slice(start);
    const named = (mark: string): string | undefined => header.find(line => line.startsWith(mark) && !line.endsWith('/dev/null'))?.slice(mark.length).trim();
    return {
      path: named('+++ b/') ?? named('--- a/') ?? header[0]?.split(' b/').at(-1) ?? '', header,
      added: body.filter(line => line.startsWith('+')).map(line => line.slice(1)), removed: body.filter(line => line.startsWith('-')).map(line => line.slice(1)),
    };
  });
}

function named(paths: readonly string[]): string {
  const more = paths.length - MAX_NAMED;
  return `${paths.slice(0, MAX_NAMED).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

const about = (what: string, paths: readonly string[]): string[] => (paths.length ? [`${what}: ${named(paths)}`] : []);

function testReasons(parts: readonly Section[]): string[] {
  const tests = parts.filter(part => IS_TEST.test(part.path));
  const count = (lines: readonly string[]): number => lines.filter(line => ASSERTION.test(line)).length;
  const weaker = tests.filter(part => !part.header.some(line => line.startsWith('deleted file')) && (count(part.removed) > count(part.added) || part.added.some(line => SKIPPED.test(line))));
  return about('Tests were weakened or skipped', weaker.map(part => part.path));
}

function fileReasons(parts: readonly Section[]): string[] {
  const having = (pattern: RegExp): string[] => parts.filter(part => part.header.some(line => pattern.test(line))).map(part => part.path);
  return [
    ...about('Deletes files', having(/^deleted file/)),
    ...about('Files that cannot be read as text', having(/^(?:Binary files|GIT binary patch)/)),
    ...about('Links, submodules or programs', having(/^(?:new mode |new file mode |index \S+ )(?:120000|160000)$|^new (?:file )?mode 100755$/)),
  ];
}

function reviewReasons({ review, candidate }: Work): string[] {
  if (review?.sha !== candidate || !review.by) return ['No second agent reviewed it'];
  if (blockingFindings(review).length) return ['The reviewer objected, and you chose to publish it anyway'];
  return review.risk ? [`The reviewer says you should look: ${review.risk}`] : [];
}

/** Why the owner should look at this before it is merged. Nothing means low risk. */
export function riskReasons(work: Work): string[] {
  const { files, diff, truncated, risky } = work;
  const paths = files.map(file => file.path);
  const parts = sections(diff);
  const changed = files.reduce((sum, file) => sum + file.added + file.removed, 0);
  return [
    ...reviewReasons(work),
    ...PATHS.flatMap(([what, pattern]) => about(what, paths.filter(path => pattern.test(path)))),
    ...about('Instructions for agents', paths.filter(path => INSTRUCTIONS.test(path) || AGENT_FILES.test(path))),
    ...about('Marked as risky in config.yml', paths.filter(path => risky.some(pattern => posix.matchesGlob(path, pattern)))),
    // Git puts quotes around names with odd characters, which the patterns above could miss.
    ...about('Unusual file names', paths.filter(path => path.startsWith('"'))),
    ...ADDED.flatMap(([what, pattern, inTests]) => about(`New code ${what}`, parts.filter(part => (inTests || !IS_TEST.test(part.path)) && part.added.some(line => pattern.test(line))).map(part => part.path))),
    ...testReasons(parts), ...fileReasons(parts),
    ...(truncated ? ['The change is too long to judge'] : []),
    ...(changed > MAX_LOW_RISK_LINES ? [`Large: ${changed} changed lines`] : []),
    ...(files.length > MAX_LOW_RISK_FILES ? [`Touches ${files.length} files`] : []),
  ];
}
