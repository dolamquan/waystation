import { describe, expect, it } from 'vitest';
import type { AgentTrigger, DeploymentDetail } from '../shared/agentPlatform.ts';
import { deployBlockedReason, deployStatus, removalEffects } from '../web/src/components/architecture/deployInsights.ts';
import { ADVANCED_SECTIONS } from '../web/src/components/architecture/sections.ts';

const detail = (release: 'candidate' | 'production', conversations: number, follows: AgentTrigger['follow'][]) => ({
  deployment: { release } as DeploymentDetail['deployment'], conversations: Array.from({ length: conversations }, () => ({}) as DeploymentDetail['conversations'][number]), triggers: follows.map(follow => ({ follow }) as AgentTrigger),
});

describe('deploying and removing an agent', () => {
  it('says why an agent cannot be deployed, and nothing when it can', () => {
    const ready = { hasRuntime: true, dirty: false, previewError: '' };
    expect(deployBlockedReason(ready)).toBeUndefined();
    expect(deployBlockedReason({ ...ready, hasRuntime: false })).toMatch(/brain/);
    expect(deployBlockedReason({ ...ready, dirty: true })).toMatch(/Save your changes/);
    expect(deployBlockedReason({ ...ready, previewError: 'Agent tool access is "Chat only".' })).toMatch(/Tool access/);
    expect(deployBlockedReason({ ...ready, previewError: 'LLM connection is unavailable.' })).toBe('LLM connection is unavailable.');
  });
  it('describes the deployed version against the current design', () => {
    const latest = { version: 2, revision: 7, status: 'active' } as Parameters<typeof deployStatus>[0];
    expect(deployStatus(undefined, 7).title).toBe('Not deployed yet');
    expect(deployStatus(latest, 7).title).toBe('v2 is up to date');
    expect(deployStatus(latest, 8).detail).toMatch(/edited since/);
  });
  it('does not claim an agent is undeployed before its status is known', () => {
    expect(deployStatus(undefined, 1, 'loading').title).toMatch(/Checking/);
    expect(deployStatus(undefined, 1, 'failed').title).toMatch(/unavailable/);
  });
  it('lists only what removing this version really does', () => {
    const other = (version: number, release: 'candidate' | 'retired' | undefined, createdAt: number) => ({ version, release, createdAt });
    expect(removalEffects(detail('candidate', 0, []), [])).toHaveLength(1);
    expect(removalEffects(detail('candidate', 2, ['production']), []).join(' ')).toMatch(/2 conversations.*1 trigger will be deleted/);
    const moving = removalEffects(detail('production', 0, ['production', 'pinned']), [other(1, 'retired', 1)]).join(' ');
    expect(moving).toMatch(/stop working until/); expect(moving).toMatch(/1 trigger will be deleted/); expect(moving).toMatch(/will move to another version/);
  });
  it('knows which of several legacy versions without a stage serves production', () => {
    const legacy = { ...detail('production', 0, []), deployment: { version: 2, createdAt: 5 } as DeploymentDetail['deployment'] };
    expect(removalEffects(legacy, [{ version: 1, createdAt: 1 }]).join(' ')).toMatch(/v1 takes over/);
    expect(removalEffects(legacy, [{ version: 3, createdAt: 9 }]).join(' ')).not.toMatch(/production version/);
  });
  it('shows deployed agents without turning on advanced sections', () => { expect(ADVANCED_SECTIONS.has('agents')).toBe(false); });
});
