import { query, type ModelInfo, type Query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { MANAGED_ENV_FLAG } from '../config.ts';
import { AsyncQueue } from './asyncQueue.ts';
import { claudeEngine, engineOption } from './claudeEngine.ts';

export interface ClaudeModelsView {
  readonly models: readonly { readonly id: string; readonly label: string }[];
  /** The Claude Code version that reported them. */
  readonly version?: string;
}

const READ_TIMEOUT_MS = 15_000;
const FRESH_MS = 60 * 60_000;
/** After a failed read (signed out, offline), so opening a few menus does not start Claude each time. */
const RETRY_MS = 60_000;

/** Exact ids instead of aliases such as "opus", so a saved choice does not change models by itself. */
export function modelOptions(models: readonly Pick<ModelInfo, 'value' | 'resolvedModel' | 'displayName'>[]): ClaudeModelsView['models'] {
  const named = models.filter((model) => model.value !== 'default').map((model) => ({ id: model.resolvedModel ?? model.value, label: model.displayName }));
  // The default is usually listed by name too. When it is not, it still has to be offered.
  const fallback = models.flatMap((model) => model.value === 'default' && model.resolvedModel ? [{ id: model.resolvedModel, label: model.resolvedModel }] : []);
  const options = [...named, ...fallback];
  return options.filter((option, index) => options.findIndex((other) => other.id === option.id) === index);
}

/** The models the signed-in Claude account can use, as its Claude Code reports them. No prompt is sent. */
export class ClaudeModels {
  private cached?: { readonly until: number; readonly view: ClaudeModelsView };
  private reading?: Promise<ClaudeModelsView>;

  async read(): Promise<ClaudeModelsView> {
    const { version } = claudeEngine();
    if (this.cached && this.cached.view.version === version && Date.now() < this.cached.until) return this.cached.view;
    return this.reading ??= this.load(version).finally(() => { this.reading = undefined; });
  }

  private async load(version: string | undefined): Promise<ClaudeModelsView> {
    const input = new AsyncQueue<SDKUserMessage>();
    let session: Query | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      session = query({ prompt: input, options: { tools: [], settingSources: [], persistSession: false, env: { ...process.env, [MANAGED_ENV_FLAG]: '1' }, ...engineOption() } });
      const models = modelOptions(await Promise.race([
        session.supportedModels(),
        new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('timed out')), READ_TIMEOUT_MS); }),
      ]));
      this.cached = { until: Date.now() + FRESH_MS, view: { models, version } };
    } catch (error) {
      console.error('[claude] the model list could not be read:', (error as Error).message);
      this.cached = { until: Date.now() + RETRY_MS, view: { models: this.cached?.view.models ?? [], version } };
    } finally {
      clearTimeout(timeout);
      input.close();
      session?.close();
    }
    return this.cached.view;
  }
}
