import type { DeploymentDetail, DeploymentSummary } from '../../../../shared/agentPlatform.ts';

/** The deployment preview refuses an agent whose tools are attached while its tool access is chat-only. */
export const isChatOnlyRefusal = (message: string | undefined): boolean => !!message && /tool access is "Chat only"/i.test(message);

/** Why the agent cannot be deployed right now, in words, or undefined when it can. */
export function deployBlockedReason({ hasRuntime, dirty, previewError }: { hasRuntime: boolean; dirty: boolean; previewError: string }): string | undefined {
  if (!hasRuntime) return 'Choose a brain below and press Save agent first.';
  if (dirty) return 'Save your changes first.';
  if (isChatOnlyRefusal(previewError)) return 'Tools are attached, but Tool access below is “Conversation only”. Change it, or detach the tools.';
  return previewError || undefined;
}

export const deployStatus = (latest: DeploymentSummary | undefined, revision: number, load: 'loading' | 'failed' | 'ready' = 'ready'): { title: string; detail: string } => {
  if (load === 'loading') return { title: 'Checking deployment…', detail: '' };
  if (load === 'failed') return { title: 'Deployment status unavailable', detail: 'Select the agent again to retry.' };
  if (!latest) return { title: 'Not deployed yet', detail: 'Deploy to chat with this agent and let triggers or other apps use it.' };
  if (latest.revision === revision) return { title: `v${latest.version} is up to date`, detail: latest.status === 'paused' ? 'Paused. Resume it from the deployment.' : 'The deployed version matches this design.' };
  return { title: `v${latest.version} is deployed`, detail: 'This workflow was edited since. Deploy again to use the changes.' };
};

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

type Version = Pick<DeploymentSummary, 'version' | 'release' | 'promotion' | 'createdAt'>;
const isProduction = (d: Pick<DeploymentSummary, 'release'>): boolean => (d.release ?? 'production') === 'production';
const promotedAt = (d: Version): number => d.promotion?.at ?? d.createdAt;
/** Deployments from before release stages all count as production; the most recently promoted one serves triggers. */
const servingVersion = (versions: readonly Version[]): Version | undefined => versions.filter(isProduction).sort((a, b) => promotedAt(b) - promotedAt(a))[0];

/** What removing this version does, in the order the operator would miss it. `others`: the agent's remaining versions. */
export function removalEffects({ deployment, conversations, triggers }: Pick<DeploymentDetail, 'deployment' | 'conversations' | 'triggers'>, others: readonly Version[]): string[] {
  const moving = others.length ? triggers.filter(t => t.follow === 'production').length : 0;
  const deleted = triggers.length - moving;
  const isServing = servingVersion([deployment, ...others]) === deployment; const next = servingVersion(others);
  return [
    ...(isServing ? [next ? `This is the production version. v${next.version} takes over triggers that follow production.` : 'This is the production version: triggers that follow production stop working until you promote another version.'] : []),
    ...(conversations.length ? [`${plural(conversations.length, 'conversation')} with this version will be deleted.`] : []),
    ...(deleted ? [`${plural(deleted, 'trigger')} will be deleted, along with any key or bot credentials.`] : []),
    ...(moving ? [`${plural(moving, 'trigger')} that follow production will move to another version and keep the same keys.`] : []),
    'Past runs stay in Agent activity but can no longer be retried. Your design is not changed.',
  ];
}
