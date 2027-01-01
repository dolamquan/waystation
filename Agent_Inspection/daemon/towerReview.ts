import type { Tower } from './tower.ts';
import type { AutomationGrant } from './automation/automation.ts';
import type { ContextDocs } from './library/contextDocs.ts';
import type { InterceptionDecision } from './domain/types.ts';
import { completionReview, saveCompletionReview } from './outputs/review.ts';
import type { OutputsDeps } from './outputs/service.ts';
import { ReviewService } from './review/service.ts';
import { ReviewHolds, type TurnChanges } from './review/holds.ts';
import { extractChangedFiles } from './outputs/extract.ts';
import type { AgentEvent } from './domain/types.ts';
import { KnowledgeService } from './knowledge/service.ts';
import type { Vaults } from './knowledge/vaults.ts';

/** Linked Notion docs refresh this often; vault-linked docs refresh at every launch instead. */
const NOTION_REFRESH_MS = 15 * 60 * 1000;
const RULES_TITLE = 'Review rules';

function guarded(label: string, fn: () => void): void {
  try { fn(); } catch (error) { console.error(`[tower] ${label} failed:`, error); }
}

/** Repeated review feedback becomes a line in one "Review rules" context doc that agents can be launched with. */
export function saveReviewRule(docs: ContextDocs, text: string): { docId: string; title: string } {
  const line = `- ${text.replace(/\s+/g, ' ').trim()}`;
  const existing = docs.list().find((doc) => doc.title === RULES_TITLE);
  if (!existing) {
    const created = docs.create({ title: RULES_TITLE, content: `# ${RULES_TITLE}\n\nStanding feedback from code reviews in Waystation. Follow these in every change.\n\n${line}\n` });
    return { docId: created.id, title: created.title };
  }
  const content = docs.get(existing.id).content;
  if (!content.split('\n').includes(line)) docs.update(existing.id, { content: `${content.trimEnd()}\n${line}\n` });
  return { docId: existing.id, title: existing.title };
}

function outputsDeps(tower: Tower): OutputsDeps {
  return {
    agent: (agentId) => tower.sessionAgent(agentId),
    events: (agentId, limit) => {
      const stored = tower.store.eventsFor(agentId, limit);
      return stored.length > 0 ? stored : tower.events(agentId);
    },
  };
}

const later = (fn: () => unknown): Promise<unknown> => Promise.resolve().then(fn);

/** Waystation MCP tools owned by review and knowledge; undefined hands the call back to the canvas tools. */
function extraTool(tower: Tower, review: ReviewService, knowledge: KnowledgeService, name: string, args: Record<string, unknown>, grant: AutomationGrant): Promise<unknown> | undefined {
  const user = { agentId: grant.agentId, cwd: grant.cwd };
  switch (name) {
    case 'vault_search': return later(async () => ({ passages: await knowledge.vaults.search(knowledge.vaults.forAgent(user, false).record.id, args.query, args.limit) }));
    case 'vault_read': return later(async () => {
      const { record, vault } = knowledge.vaults.forAgent(user, false);
      const found = await knowledge.vaults.read(record.id, args.path, typeof args.page === 'number' ? args.page : undefined);
      return { note: found.kind === 'note' ? vault.read(found.path) : { path: found.path, title: found.title, content: found.text } };
    });
    case 'vault_backlinks': return later(() => ({ notes: knowledge.agentVault(false, user).backlinks(args.note) }));
    case 'vault_write': return later(() => {
      const { record, vault } = knowledge.vaults.forAgent(user, true);
      const created = vault.create(args.title, args.content);
      knowledge.vaults.index.touch(`vault:${record.id}`);
      tower.store.audit('vault_write', grant.agentId, { path: created.path });
      return created;
    });
    case 'submit_review_findings': return later(() => review.submitFindings(grant.agentId, args));
    default: return undefined;
  }
}

/** Files the agent changed since its latest prompt (cheap: from recorded tool calls, no diff). */
export function turnChangesFrom(events: readonly AgentEvent[], cwd: string | undefined): TurnChanges {
  const turnStartedAt = events.reduce((latest, event) => (event.kind === 'prompt' && event.ts > latest ? event.ts : latest), 0);
  const inTurn = events.filter((event) => event.ts >= turnStartedAt);
  return { turnStartedAt, filesChanged: extractChangedFiles(inTurn, cwd).filter((file) => file.insideCwd).length };
}

function wireHolds(tower: Tower, review: ReviewService, events: (agentId: string) => readonly AgentEvent[]): ReviewHolds {
  const holds = new ReviewHolds({
    store: tower.store,
    now: () => Date.now(),
    canHold: (agent) => agent.tier === 'A' && !!agent.cwd && !agent.observation && !review.reviewers.isReviewer(agent.id),
    turnChanges: (agentId) => turnChangesFrom(events(agentId), tower.sessionAgent(agentId)?.cwd),
    setWaiting: (agentId, waiting) => tower.registry.setOverride(agentId, { status: waiting ? 'waiting' : undefined }),
    resume: (agentId) => tower.resumeAfterReview(agentId),
    stop: (agentId) => tower.stopAgent(agentId),
    recordHistory: (agentId, decision, details) => {
      void review.recordHistory(agentId, decision, details).catch((error: Error) => console.error('[tower] review history failed:', error));
    },
    event: (agentId, text) => tower.registry.pushEvent({ agentId, ts: Date.now(), kind: 'system', summary: text }),
    audit: (action, target, detail) => tower.store.audit(action, target, detail),
  });
  review.useHolds(holds);
  holds.recoverAfterRestart();
  return holds;
}

export interface ReviewWiring {
  readonly review: ReviewService;
  /** "Require my review": agents held at the end of a turn until the operator decides. */
  readonly holds: ReviewHolds;
  readonly knowledge: KnowledgeService;
  readonly stop: () => void;
}

/** Creates the review and knowledge services and connects them to events, teams, docs, MCP and the hook gate. */
export function wireReview(tower: Tower, vaults: Vaults): ReviewWiring {
  const knowledge = new KnowledgeService({
    vaults,
    store: tower.store,
    notion: tower.library.connectors,
    docs: tower.library.docs,
    teams: { createTask: (teamId, raw) => tower.teams.createTask(teamId, raw) },
    audit: (action, target, detail) => tower.store.audit(action, target, detail),
  });
  const deps = outputsDeps(tower);
  const review = new ReviewService({
    store: tower.store,
    agent: (agentId) => tower.sessionAgent(agentId),
    agents: () => tower.registry.list(),
    events: (agentId, limit) => deps.events(agentId, limit),
    instruct: (agentId, text) => tower.instruct(agentId, text),
    heldAtApproval: (agentId) => tower.interceptions.list().some((pending) => pending.agentId === agentId),
    launchReviewer: (spec) => tower.launch({ vendor: spec.vendor, cwd: spec.cwd, prompt: spec.prompt, name: spec.name }, { writeRoot: spec.writeRoot }),
    stopAgent: (agentId) => tower.stopAgent(agentId),
    saveRule: (text) => saveReviewRule(tower.library.docs, text),
    exportReview: (record) => knowledge.exportReview(record),
    setGateFlag: (agent, on) => { if (agent.tier === 'B' && agent.sessionId) tower.flags.setReviewGate(agent.sessionId, on); },
    markReviewed: async (agentId, note) => {
      const current = await completionReview(deps, tower.store, agentId);
      await saveCompletionReview(deps, tower.store, agentId, { fingerprint: current.fingerprint, decision: 'reviewed', acceptance: note, unresolved: '', checksReviewed: false });
    },
    audit: (action, target, detail) => tower.store.audit(action, target, detail),
  });
  const holds = wireHolds(tower, review, (agentId) => deps.events(agentId, 3000));
  tower.library.docs.beforeRead = (id) => knowledge.refreshVaultDocSync(id);
  tower.library.automation.extraTools = (name, args, grant) => extraTool(tower, review, knowledge, name, args, grant);
  tower.registry.on('event', (event) => guarded('review snapshots', () => review.observe(event)));
  tower.teams.on('teams', (views) => { void knowledge.syncDone(views).catch((error: Error) => console.error('[tower] task sync failed:', error)); });
  const timer = setInterval(() => { void knowledge.refreshAll('notion').catch(() => undefined); }, NOTION_REFRESH_MS);
  timer.unref();
  return { review, holds, knowledge, stop: () => clearInterval(timer) };
}

/** The hook's /hook/gate request: deny when the gate blocks, otherwise "allow" (the hook then stays silent). */
export async function hookGateDecision(tower: Tower, review: ReviewService, agentId: string, input: Record<string, unknown>): Promise<InterceptionDecision> {
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input as Record<string, unknown> : {};
  const command = typeof toolInput.command === 'string' ? toolInput.command : '';
  const decision = await review.gateDecision(agentId, command);
  if (!decision.allow) tower.registry.pushEvent({ agentId, ts: Date.now(), kind: 'system', summary: 'Review gate blocked a commit or push: approve the changes in Review first.' });
  return decision.allow ? { behavior: 'allow' } : { behavior: 'deny', message: decision.message };
}
