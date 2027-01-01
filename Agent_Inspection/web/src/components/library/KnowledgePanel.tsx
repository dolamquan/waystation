import { useCallback, useEffect, useState } from 'react';
import { request, type Agent } from '../../api.ts';
import { knowledgeApi, type KnowledgeView } from '../../reviewApi.ts';
import { VaultManager } from '../vaults/VaultManager.tsx';
import type { LibraryPanelProps } from './LibraryView.tsx';

type Source = 'obsidian' | 'notion';
type Run = (work: () => Promise<unknown>, done: string) => Promise<void>;

function useKnowledge(notify: LibraryPanelProps['notify']) {
  const [view, setView] = useState<KnowledgeView>();
  const [error, setError] = useState<string>();
  const refresh = useCallback(async () => {
    try { setView(await knowledgeApi.view()); setError(undefined); } catch (cause) { setError((cause as Error).message); }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);
  const run: Run = useCallback(async (work, done) => {
    try { await work(); notify(done); await refresh(); } catch (cause) { notify((cause as Error).message, 'error'); }
  }, [notify, refresh]);
  return { view, error, refresh, run };
}

/** Vaults, and what Waystation itself saves in the default one. */
function ObsidianSection({ view, agents, run, refresh, notify }: { readonly view: KnowledgeView; readonly agents: readonly Agent[]; readonly run: Run; readonly refresh: () => Promise<void> } & LibraryPanelProps) {
  const current = view.settings.obsidian;
  const changed = useCallback(() => void refresh(), [refresh]);
  return (
    <section className="ops-section">
      <VaultManager agents={agents} notify={notify} onChanged={changed} />
      <p className="muted">Agents get <code>vault_search</code>, <code>vault_read</code> and <code>vault_backlinks</code> through the Waystation MCP. <code>vault_write</code> only creates new notes, in the one folder you allow.</p>
      {current && <label className="review-check"><input type="checkbox" checked={current.exportReviews} onChange={(event) => void run(() => knowledgeApi.save({ obsidian: { exportReviews: event.target.checked } }), 'Saved.')} />Save each approved review as a note in “{current.writeFolder}/Reviews” in the default vault</label>}
    </section>
  );
}

function NotionSection({ view, run }: { readonly view: KnowledgeView; readonly run: Run }) {
  const current = view.settings.notion;
  const [accountId, setAccountId] = useState(current?.accountId ?? view.notionAccounts[0]?.id ?? '');
  const [parent, setParent] = useState(current?.reviewsParentPageId ?? '');
  const [exportReviews, setExportReviews] = useState(current?.exportReviews ?? false);
  const save = () => run(() => knowledgeApi.save({ notion: { accountId, exportReviews, reviewsParentPageId: parent.trim() } }), 'Notion saved.');
  return (
    <section className="ops-section knowledge-section" aria-labelledby="knowledge-notion">
      <header>
        <h3 id="knowledge-notion">Notion</h3>
        <p className="muted">Two ways in. <b>For coding agents directly:</b> add the <i>Notion</i> preset under Tools &amp; plugins (Notion’s hosted MCP; each agent signs in with OAuth). <b>For Waystation and Architecture agents:</b> connect a Notion integration token under Architecture → App access, then choose it here. It powers review exports, linked docs and task import, and agents only get it through grants you approve.</p>
      </header>
      <div className="knowledge-body">
      {view.notionAccounts.length === 0 ? <p className="review-note">No Notion connection yet. Create an internal integration at notion.so/profile/integrations, add it in Architecture → App access, and share the pages you want with it.</p> : <>
        <div className="knowledge-grid">
          <label>Connection<select className="text-input" value={accountId} onChange={(event) => setAccountId(event.target.value)}>{view.notionAccounts.map((account) => <option key={account.id} value={account.id}>{account.label} · {account.status}</option>)}</select></label>
          <label>Reviews parent page (link)<input className="text-input" value={parent} placeholder="https://www.notion.so/…" onChange={(event) => setParent(event.target.value)} /></label>
        </div>
        <label className="review-check"><input type="checkbox" checked={exportReviews} onChange={(event) => setExportReviews(event.target.checked)} />Create a page for each approved review under the parent page</label>
        <div className="review-row">
          <button className="btn btn-go" disabled={!accountId || (exportReviews && !parent.trim())} onClick={() => void save()}>{current ? 'Save' : 'Use this connection'}</button>
          {current && <button className="btn" onClick={() => void run(() => knowledgeApi.save({ notion: null }), 'Notion disconnected from Waystation.')}>Disconnect</button>}
        </div>
      </>}
      </div>
    </section>
  );
}

function LinkedDocs({ view, run }: { readonly view: KnowledgeView; readonly run: Run }) {
  const [source, setSource] = useState<Source>(view.settings.obsidian ? 'obsidian' : 'notion');
  const [ref, setRef] = useState('');
  const [title, setTitle] = useState('');
  const ready = source === 'obsidian' ? !!view.settings.obsidian : !!view.settings.notion;
  const link = () => run(async () => {
    await knowledgeApi.linkDoc({ source, ref: ref.trim(), title: title.trim() || undefined });
    setRef('');
    setTitle('');
  }, 'Linked. It is now in Context docs.');
  return (
    <section className="ops-section knowledge-section" aria-labelledby="knowledge-docs">
      <header>
        <h3 id="knowledge-docs">Live context docs</h3>
        <p className="muted">A context doc that follows a note: vault notes are re-read each time an agent launches with the doc; Notion pages refresh every 15 minutes or when you click Refresh. Attach them in New agent like any context doc.</p>
      </header>
      <div className="knowledge-body">
      <div className="knowledge-grid">
        <label>Source<select className="text-input" value={source} onChange={(event) => setSource(event.target.value as Source)}><option value="obsidian">Obsidian note</option><option value="notion">Notion page</option></select></label>
        <label>{source === 'obsidian' ? 'Note path in the vault' : 'Notion page link'}<input className="text-input" value={ref} placeholder={source === 'obsidian' ? 'Projects/Conventions.md' : 'https://www.notion.so/…'} onChange={(event) => setRef(event.target.value)} /></label>
        <label>Title (optional)<input className="text-input" value={title} onChange={(event) => setTitle(event.target.value)} /></label>
      </div>
      <button className="btn btn-go" disabled={!ready || !ref.trim()} title={ready ? undefined : `Connect ${source === 'obsidian' ? 'a vault' : 'Notion'} first`} onClick={() => void link()}>Link as context doc</button>
      {view.docLinks.length > 0 && <ul className="knowledge-links">{view.docLinks.map((item) => (
        <li key={item.id}>
          <span><strong>{item.source === 'obsidian' ? 'Obsidian' : 'Notion'}</strong> <code>{item.ref}</code> <span className="muted">· refreshed {new Date(item.refreshedAt).toLocaleString()}</span>{item.error && <span className="review-warn"> · {item.error}</span>}</span>
          <button className="btn btn-small" onClick={() => void run(() => knowledgeApi.refreshDoc(item.id), 'Refreshed.')}>Refresh</button>
        </li>
      ))}</ul>}
      </div>
    </section>
  );
}

interface TeamOption { readonly id: string; readonly name: string; readonly status: string }

function TaskImport({ view, run }: { readonly view: KnowledgeView; readonly run: Run }) {
  const [teams, setTeams] = useState<readonly TeamOption[]>([]);
  const [teamId, setTeamId] = useState('');
  const [source, setSource] = useState<Source>(view.settings.obsidian ? 'obsidian' : 'notion');
  const [ref, setRef] = useState('');
  useEffect(() => {
    let live = true;
    request<{ teams: TeamOption[] }>('GET', '/api/teams')
      .then(({ teams: list }) => {
        if (!live) return;
        const active = list.filter((team) => team.status !== 'disbanded');
        setTeams(active);
        setTeamId((id) => id || active[0]?.id || '');
      })
      .catch(() => { if (live) setTeams([]); });
    return () => { live = false; };
  }, []);
  const importTasks = () => run(async () => {
    const result = await knowledgeApi.importTasks({ teamId, source, ref: ref.trim() });
    if (result.imported === 0 && result.skipped === 0) throw new Error('No open tasks found there.');
  }, 'Tasks imported.');
  return (
    <section className="ops-section knowledge-section" aria-labelledby="knowledge-tasks">
      <header>
        <h3 id="knowledge-tasks">Import tasks to a team board</h3>
        <p className="muted">Open checklist items (<code>- [ ] …</code>) from a vault note, or rows of a Notion database that aren’t done, become team tasks. When a team finishes one, it is ticked in the note, or its checkbox or status is set to Done in Notion.</p>
      </header>
      <div className="knowledge-body">
      {teams.length === 0 ? <p className="review-note">No active team. Create one from the console board first.</p> : <>
        <div className="knowledge-grid">
          <label>Team<select className="text-input" value={teamId} onChange={(event) => setTeamId(event.target.value)}>{teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}</select></label>
          <label>Source<select className="text-input" value={source} onChange={(event) => setSource(event.target.value as Source)}><option value="obsidian">Obsidian note</option><option value="notion">Notion database</option></select></label>
          <label>{source === 'obsidian' ? 'Note path' : 'Database link'}<input className="text-input" value={ref} onChange={(event) => setRef(event.target.value)} /></label>
        </div>
        <button className="btn btn-go" disabled={!teamId || !ref.trim()} onClick={() => void importTasks()}>Import open tasks</button>
      </>}
      </div>
    </section>
  );
}

/** Library → Notes & knowledge: Obsidian vault and Notion. */
export function KnowledgePanel({ agents, notify }: LibraryPanelProps & { readonly agents: readonly Agent[] }) {
  const { view, error, refresh, run } = useKnowledge(notify);
  if (!view) {
    return error
      ? <div className="detail-load-error" role="alert"><p>Couldn’t load notes settings. {error}</p><button className="btn" onClick={() => void refresh()}>Try again</button></div>
      : <p className="workspace-loading">Loading…</p>;
  }
  return (
    <div className="knowledge-panel">
      <ObsidianSection view={view} agents={agents} run={run} refresh={refresh} notify={notify} />
      <NotionSection key={`n-${view.settings.notion?.accountId ?? ''}-${view.notionAccounts.length}`} view={view} run={run} />
      <LinkedDocs view={view} run={run} />
      <TaskImport view={view} run={run} />
    </div>
  );
}
