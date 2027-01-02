import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';

export const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
export const VENDOR_NAMES = ['codex', 'claude'] as const;
export type VendorName = (typeof VENDOR_NAMES)[number];

const stepSchema = z.string().min(1).max(2_000);
const modelName = z.string().regex(/^[A-Za-z0-9][\w.:[\]-]*$/);
export const repoRulesSchema = z.strictObject({
  setup: stepSchema.optional(),
  checks: z.array(z.strictObject({ name: z.string().min(1).max(80), run: stepSchema })).min(1).max(20),
});

const repoSchema = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'use owner/name'),
  remote: z.string().min(1).refine(value => !value.startsWith('-'), 'cannot start with "-"').optional(),
  base: z.string().regex(SAFE_REF).default('main'),
  /** "github" opens a pull request; "branch" only pushes, for trying Foundry on a local repo. */
  publish: z.enum(['github', 'branch']).default('github'),
  /** Judge finished work and offer to merge it. False leaves merging entirely to the owner. */
  merge: z.boolean().default(true),
  /** Extra paths the owner always wants to look at, like "src/billing/**". */
  risky: z.array(z.string().min(1).max(200)).max(100).default([]),
  /** How to check work, for a repo without a .foundry.yml. */
  rules: repoRulesSchema.optional(),
}).refine(repo => repo.publish === 'github' || repo.remote, 'a "branch" repo needs a remote');

const configSchema = z.strictObject({
  repos: z.array(repoSchema).nullish().transform(repos => repos ?? []),
  github: z.strictObject({ appId: z.number().int().positive() }).optional(),
  builders: z.array(z.enum(VENDOR_NAMES)).min(1).default(['codex', 'claude']),
  /** Who turns ideas into plans. */
  refiners: z.array(z.enum(VENDOR_NAMES)).min(1).default(['claude', 'codex']),
  /** Who may review. Always another agent than the one that did the work. An empty list turns reviews off. */
  reviewers: z.array(z.enum(VENDOR_NAMES)).default(['claude', 'codex']),
  /** One model for everything, or one per difficulty. "default" means the agent's own choice. */
  models: z.partialRecord(z.enum(VENDOR_NAMES), z.union([modelName, z.strictObject({ simple: modelName.optional(), normal: modelName.optional(), hard: modelName.optional() })])).default({}),
  limits: z.strictObject({
    buildMinutes: z.number().positive().max(240).default(45),
    refineMinutes: z.number().positive().max(240).default(20),
    reviewMinutes: z.number().positive().max(240).default(20),
    checkMinutes: z.number().positive().max(240).default(20),
    /** An agent rests once this much of its 5-hour or weekly limit is used, so the owner keeps the rest. 100 uses it all. */
    stopAtPercent: z.number().min(1).max(100).default(70),
    stopAtWeeklyPercent: z.number().min(1).max(100).default(90),
    memory: z.string().regex(/^\d+[mg]$/).default('4g'),
    cpus: z.number().positive().default(2),
  }).prefault({}),
  upkeep: z.strictObject({
    /** Hour of the day for the phone's daily summary. Null sends none. */
    summaryHour: z.number().int().min(0).max(23).nullable().default(8),
    /** Where nightly backups go. Another disk is safer than the default folder. */
    backupDir: z.string().min(1).optional(),
    keepBackups: z.number().int().min(1).max(365).default(14),
    /** Called every 5 minutes, so an outside service can warn when the calls stop. */
    heartbeatUrl: z.url({ protocol: /^https$/ }).optional(),
  }).prefault({}),
});

export type RepoConfig = z.infer<typeof repoSchema>;
export type Config = z.infer<typeof configSchema> & { readonly home: string };
export type RepoRules = z.infer<typeof repoRulesSchema>;

export class ConfigError extends Error {}

function parseYaml<S extends z.ZodType>(schema: S, text: string, source: string): z.output<S> {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    throw new ConfigError(`${source} is not valid YAML: ${error instanceof Error ? error.message : String(error)}`);
  }
  const result = schema.safeParse(raw ?? {});
  if (!result.success) throw new ConfigError(`${source}: ${z.prettifyError(result.error)}`);
  return result.data;
}

export const parseRepoRules = (text: string): RepoRules => parseYaml(repoRulesSchema, text, '.foundry.yml');

export const foundryHome = (env: NodeJS.ProcessEnv = process.env): string => env.FOUNDRY_HOME ?? join(homedir(), '.foundry');
export const secretsDir = (home: string): string => join(home, 'secrets');

export const parseConfig = (text: string, source: string): z.output<typeof configSchema> => parseYaml(configSchema, text, source);

export function loadConfig(home: string): Config {
  const path = join(home, 'config.yml');
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new ConfigError(`${path} is missing. Run "foundry init" first.`);
  }
  return { ...parseConfig(text, path), home };
}

export function repoConfig(config: Config, name: string): RepoConfig {
  const repo = config.repos.find(entry => entry.name === name);
  if (!repo) throw new ConfigError(`${name} is not listed under "repos" in config.yml.`);
  return repo;
}

export const remoteOf = (repo: RepoConfig): string => repo.remote ?? `https://github.com/${repo.name}.git`;
