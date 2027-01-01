import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { claudeRateLimitEvent, latestPerWindow } from '../../usage/planLimits.ts';
import type { PlanLimit } from '../../usage/windowTypes.ts';
import { secretsDir } from '../config.ts';
import { BUILD_OUTPUT, BUILD_OUTPUT_JSON_SCHEMA, classifyError, parseLine, type AgentCommand, type AgentOutcome, type BuildOutput, type Json, type OutputParser, type OutputSpec, type Vendor } from './types.ts';

export const claudeTokenPath = (home: string): string => join(secretsDir(home), 'claude-token');

function readToken(home: string): string {
  try {
    return readFileSync(claudeTokenPath(home), 'utf8').trim();
  } catch {
    return '';
  }
}

export class ClaudeParser<T = BuildOutput> implements OutputParser<T> {
  private readonly spec: OutputSpec<T>;
  private result: Json | undefined;
  private rejectedUntil: number | null = null;
  private seen: readonly PlanLimit[] = [];

  constructor(spec: OutputSpec<T> = BUILD_OUTPUT as unknown as OutputSpec<T>) { this.spec = spec; }

  line(raw: string): void {
    const event = parseLine(raw);
    if (!event) return;
    const limit = claudeRateLimitEvent(event, Date.now());
    if (limit) this.seen = latestPerWindow([...this.seen, limit]);
    if (event.type === 'result') this.result = event;
    const info = event.rate_limit_info as Json | undefined;
    if (event.type === 'rate_limit_event' && info?.status === 'rejected' && typeof info.resetsAt === 'number') this.rejectedUntil = info.resetsAt * 1000;
  }

  limits(): readonly PlanLimit[] { return this.seen; }

  finish(exit: { readonly code: number; readonly stderr: string }): AgentOutcome<T> {
    const result = this.result;
    if (!result) return classifyError(exit.stderr.trim() || `claude exited ${exit.code} without a result.`, this.rejectedUntil);
    if (result.is_error || (result.subtype ?? 'success') !== 'success') {
      const message = String(result.result ?? result.api_error ?? result.subtype ?? 'claude reported an error');
      if (result.api_error_status === 429) return { kind: 'limit', until: this.rejectedUntil, message };
      if (result.api_error_status === 401) return { kind: 'auth', message };
      return classifyError(message, this.rejectedUntil);
    }
    return this.spec.read(result.structured_output);
  }
}

/** Claude Code on the owner's plan, signed in with a `claude setup-token` token. */
export class ClaudeVendor implements Vendor {
  readonly name = 'claude';
  private readonly home: string;

  constructor(home: string) { this.home = home; }

  configured(): boolean { return readToken(this.home) !== ''; }

  command(model: string | undefined, jsonSchema = BUILD_OUTPUT_JSON_SCHEMA): AgentCommand {
    return {
      args: [
        'claude', '-p', '--output-format', 'stream-json', '--verbose', '--json-schema', jsonSchema,
        // The container is the boundary. Settings committed to the repo are skipped, since an earlier run could have written them.
        '--dangerously-skip-permissions', '--strict-mcp-config', '--setting-sources', 'user', '--no-session-persistence',
        ...(model ? ['--model', model] : []),
      ],
      // ANTHROPIC_API_KEY is deliberately never passed: it would override the plan and bill per token.
      env: { CLAUDE_CODE_OAUTH_TOKEN: readToken(this.home), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
      files: [],
      keep: [],
    };
  }

  parser<T = BuildOutput>(spec?: OutputSpec<T>): OutputParser<T> { return new ClaudeParser(spec); }

  absorb(): void { /* The setup token never changes. */ }
}
