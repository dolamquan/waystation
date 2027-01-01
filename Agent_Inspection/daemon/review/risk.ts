import type { DiffFile, RiskFlag, RiskKind, RiskSeverity } from '../../shared/review.ts';

/**
 * Deterministic risk flags for a changed file: no model involved, so the same diff always gets the same flags.
 * They point the reviewer at what to read first; they never block anything on their own.
 */

const WEIGHT: Readonly<Record<RiskSeverity, number>> = { high: 10, medium: 4, low: 1 };

const TEST_PATH = /(^|\/)(__tests__|tests?|spec|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$/i;
const LOCKFILE = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|Gemfile\.lock|go\.sum|composer\.lock)$/i;
const MANIFEST = /(^|\/)(package\.json|requirements[^/]*\.txt|pyproject\.toml|Cargo\.toml|go\.mod|Gemfile|composer\.json|[^/]+\.csproj|build\.gradle(\.kts)?|pom\.xml)$/i;
const CI_CONFIG = /(^|\/)(\.github\/workflows\/|\.gitlab-ci\.yml$|azure-pipelines\.yml$|Jenkinsfile$|Dockerfile[^/]*$|docker-compose[^/]*\.ya?ml$|\.circleci\/|tsconfig[^/]*\.json$|vite\.config\.|vitest\.config\.|jest\.config\.|eslint\.config\.|\.eslintrc|electron-builder\.yml$|\.npmrc$|\.husky\/)/i;
const ENV_FILE = /(^|\/)\.env($|\.)/i;
const AUTH_PATH = /(^|[/_.-])(auth|security|crypto|permissions?|secrets?|passwords?|tokens?|session|oauth|login|acl|cipher)([/_.-]|s?\.[a-z]+$)/i;
const MIGRATION = /(^|\/)(migrations?|migrate)\/|\.sql$/i;
const DOC_PATH = /\.(md|mdx|rst|txt)$|(^|\/)docs?\//i;
const TYPE_PATH = /(^|\/)(types?|shared|schemas?|models?|interfaces?|contracts?)(\/|\.[cm]?[jt]s$)|\.d\.ts$/i;
const API_PATH = /(^|\/)(api|routes?|controllers?|handlers?|endpoints?)\//i;
const UI_PATH = /\.(tsx|jsx|vue|svelte|css|scss|html)$|(^|\/)(components?|web|ui|views?|pages)\//i;
const CONFIG_PATH = /\.(json|ya?ml|toml|ini|cfg)$|(^|\/)\.[^/]+rc$|config\./i;

const ASSERTION = /\b(expect|assert\w*|should|toBe|toEqual|toThrow|toMatch\w*|t\.(Error|Fatal|Fail)\w*|self\.assert\w*|pytest\.raises)\b/;
const SKIP = /\b(it|test|describe)\.(skip|only|todo)\(|\bx(it|describe|test)\(|@pytest\.mark\.(skip|xfail)|\bt\.Skip\(|@Disabled\b|@Ignore\b/;
const SECRET = /(AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bsk-[A-Za-z0-9_-]{20,}|\bghp_[A-Za-z0-9]{30,}|\bxox[abp]-[A-Za-z0-9-]{10,}|(api[_-]?key|secret|password|passwd|token)\s*[:=]\s*['"][^'"\s]{12,}['"])/i;

const LARGE_DELETION_LINES = 80;

const flag = (kind: RiskKind, severity: RiskSeverity, message: string): RiskFlag => ({ kind, severity, message });

export const isTestPath = (path: string): boolean => TEST_PATH.test(path);
export const isDocPath = (path: string): boolean => DOC_PATH.test(path);

/** Flags that need only the path: cheap enough for the review inbox. */
export function pathFlags(path: string, status: DiffFile['status'] = 'modified'): RiskFlag[] {
  const flags: RiskFlag[] = [];
  if (status === 'deleted' && isTestPath(path)) flags.push(flag('test-deleted', 'high', 'A test file was deleted.'));
  else if (status === 'deleted') flags.push(flag('file-deleted', 'medium', 'File deleted.'));
  if (ENV_FILE.test(path)) flags.push(flag('env-file', 'high', 'Environment file changed: check for secrets and local-only settings.'));
  if (LOCKFILE.test(path)) flags.push(flag('lockfile', 'medium', 'Lockfile changed: dependency versions moved.'));
  else if (MANIFEST.test(path)) flags.push(flag('dependency', 'medium', 'Dependency manifest changed.'));
  if (CI_CONFIG.test(path)) flags.push(flag('ci-config', 'medium', 'Build, CI or tool configuration changed.'));
  if (MIGRATION.test(path)) flags.push(flag('migration', 'high', 'Database migration or SQL changed.'));
  if (AUTH_PATH.test(path) && !isTestPath(path)) flags.push(flag('auth', 'high', 'Security-sensitive code (auth, sessions, secrets or permissions).'));
  return flags;
}

function lineCounts(file: DiffFile, pattern: RegExp): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (!pattern.test(line.text)) continue;
      if (line.kind === 'add') added++;
      else if (line.kind === 'del') removed++;
    }
  }
  return { added, removed };
}

function contentFlags(file: DiffFile): RiskFlag[] {
  const flags: RiskFlag[] = [];
  if (isTestPath(file.path) && file.status !== 'deleted') {
    const assertions = lineCounts(file, ASSERTION);
    if (assertions.removed > assertions.added) {
      flags.push(flag('tests-weakened', 'high', `${assertions.removed - assertions.added} more assertion line(s) removed than added.`));
    }
    if (lineCounts(file, SKIP).added > 0) flags.push(flag('skip-added', 'high', 'A test was skipped, focused (.only) or marked to-do.'));
  }
  if (lineCounts(file, SECRET).added > 0) flags.push(flag('secret', 'high', 'An added line looks like a credential or private key.'));
  if (file.deletions >= LARGE_DELETION_LINES && file.deletions > file.additions * 3) {
    flags.push(flag('large-deletion', 'medium', `${file.deletions} lines removed, ${file.additions} added.`));
  }
  return flags;
}

export interface RiskContext {
  /** This agent's tool calls wrote the file. */
  readonly byAgent: boolean;
  /** The agent edited an existing file without reading it first (only judged for agents that use a Read tool). */
  readonly unreadEdit: boolean;
}

export function riskFlags(file: DiffFile, context: RiskContext): RiskFlag[] {
  const flags = [...pathFlags(file.path, file.status), ...contentFlags(file)];
  if (context.unreadEdit) flags.push(flag('unread-edit', 'medium', 'Edited without reading the file first in this scope.'));
  if (!context.byAgent) flags.push(flag('not-by-agent', 'low', 'No recorded tool call from this agent wrote this file: another agent, a script or you may have changed it.'));
  return flags;
}

export const riskScore = (flags: readonly RiskFlag[]): number => flags.reduce((sum, item) => sum + WEIGHT[item.severity], 0);

/** Suggested reading order: types → core logic → API → UI → config → tests → docs. Lower reads first. */
export function readingRank(path: string): number {
  if (isTestPath(path)) return 5;
  if (isDocPath(path)) return 6;
  if (TYPE_PATH.test(path)) return 0;
  if (API_PATH.test(path)) return 2;
  if (UI_PATH.test(path)) return 3;
  if (CONFIG_PATH.test(path) || LOCKFILE.test(path) || MANIFEST.test(path) || CI_CONFIG.test(path)) return 4;
  return 1;
}
