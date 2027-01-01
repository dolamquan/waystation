import { useState } from 'react';
import type { FormEvent } from 'react';
import { CHAT_TRIGGER_KINDS, TRIGGER_EVENTS, TRIGGER_EVENT_LABEL, type AgentTrigger, type DeploymentDetail, type TriggerEvent, type TriggerKind } from '../../../../shared/agentPlatform.ts';
import { request } from '../../api.ts';
import { TriggerKeyNotice, type IssuedKey } from './TriggerKeyNotice.tsx';

const enc = encodeURIComponent;
const KIND_LABEL: Record<TriggerKind, string> = { interval: 'Scheduled interval', webhook: 'Webhook (saved task)', app: 'Application (own questions)', event: 'Workspace event', telegram: 'Telegram bot', slack: 'Slack bot' };
type ChatKind = 'telegram' | 'slack';
const ID_HINT: Record<ChatKind, string> = {
  telegram: 'Telegram chat ids, separated by spaces or commas. Message the bot once and it replies with your chat id.',
  slack: 'Slack channel ids (C…, or D… for a direct message) or user ids (U…). Message the bot once and it replies with the ids to add.',
};
const isChat = (kind: TriggerKind): kind is ChatKind => CHAT_TRIGGER_KINDS.includes(kind);
const splitIds = (text: string): string[] => text.split(/[\s,]+/).map(v => v.trim()).filter(Boolean);

type Props = { detail: DeploymentDetail; reload: () => Promise<void> };
type Act = (url: string, body: unknown) => Promise<boolean>;

function describe(t: AgentTrigger): string {
  if (t.kind === 'interval') return `Every ${t.intervalMinutes} minutes`;
  if (t.kind === 'webhook') return 'Authenticated webhook';
  if (t.kind === 'app') return `Application · ${t.hasToken ? 'key created' : 'no key yet'}`;
  if (t.kind === 'event') return t.event ? TRIGGER_EVENT_LABEL[t.event] : 'Workspace event';
  const senders = t.allowFrom?.length ?? 0;
  return `${KIND_LABEL[t.kind]} · ${t.hasToken ? 'connected' : 'not connected'} · ${senders ? `${senders} allowed sender${senders === 1 ? '' : 's'}` : 'no allowed senders yet'}`;
}

function ConnectBot({ trigger, act, isBusy }: { trigger: AgentTrigger; act: Act; isBusy: boolean }) {
  const [token, setToken] = useState(''); const [botToken, setBotToken] = useState(''); const [appToken, setAppToken] = useState('');
  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const body = trigger.kind === 'telegram' ? { token } : { botToken, appToken };
    void act(`/api/agent-triggers/${enc(trigger.id)}/credentials`, body).then(ok => { if (ok) { setToken(''); setBotToken(''); setAppToken(''); } });
  };
  return <form className="platform-form" onSubmit={handleSubmit}>
    <h3>{trigger.hasToken ? 'Replace bot credentials' : 'Connect the bot'}</h3>
    {trigger.kind === 'telegram'
      ? <><p className="platform-help">Create a bot with @BotFather in Telegram and paste its token. Waystation polls Telegram from this machine, so no public URL is needed.</p>
        <label>Bot token<input className="text-input platform-code" type="password" autoComplete="off" value={token} onChange={e => setToken(e.target.value)} required /></label></>
      : <><p className="platform-help">Create a Slack app with Socket Mode on. Bot scopes: chat:write, app_mentions:read, im:history. Events: app_mention, message.im. Add an app-level token with connections:write.</p>
        <label>Bot token (xoxb-)<input className="text-input platform-code" type="password" autoComplete="off" value={botToken} onChange={e => setBotToken(e.target.value)} required /></label>
        <label>App-level token (xapp-)<input className="text-input platform-code" type="password" autoComplete="off" value={appToken} onChange={e => setAppToken(e.target.value)} required /></label></>}
    <div className="arch-actions"><button className="btn btn-small" disabled={isBusy}>Save credentials</button></div>
  </form>;
}

function AllowList({ kind, allowFrom, url, act, isBusy }: { kind: ChatKind; allowFrom: readonly string[]; url: string; act: Act; isBusy: boolean }) {
  const [ids, setIds] = useState(allowFrom.join(' '));
  const handleSubmit = (e: FormEvent) => { e.preventDefault(); void act(url, { allowFrom: splitIds(ids) }); };
  return <form className="platform-form" onSubmit={handleSubmit}>
    <label className="platform-wide">Allowed senders<input aria-label="Allowed senders" className="text-input platform-code" value={ids} onChange={e => setIds(e.target.value)} /></label>
    <p className="platform-help">{ID_HINT[kind]} Everyone else is refused.</p>
    <div className="arch-actions"><button className="btn btn-small" disabled={isBusy}>Save allowed senders</button></div>
  </form>;
}

function TriggerRow({ trigger: t, version, base, act, isBusy, onKey }: { trigger: AgentTrigger; version: number; base: string; act: Act; isBusy: boolean; onKey: (trigger: AgentTrigger) => void }) {
  const url = `${base}/triggers/${enc(t.id)}`;
  const chat = isChat(t.kind);
  const summary = t.kind === 'interval' && t.enabled ? `Next: ${new Date(t.nextAt!).toLocaleString()}` : t.text;
  const follows = t.follow === 'production' ? 'Runs the production version' : `Pinned to v${version}`;
  const cannotEnable = chat && !t.hasToken && !t.enabled;
  return <li>
    <div>
      <strong>{t.name}</strong>
      <p>{describe(t)} · {t.enabled ? 'Enabled' : 'Disabled'} · {follows}</p>
      {t.kind === 'webhook' && <code>POST /agent/agent-platform/{t.id}/invoke[?wait=seconds]</code>}
      {t.kind === 'app' && <code>POST /agent/apps/{t.id}/runs[?wait=seconds]</code>}
      {t.lastError && <p className="arch-error">{t.lastError}</p>}
      {summary && <small>{summary}</small>}
      {isChat(t.kind) && <ConnectBot trigger={t} act={act} isBusy={isBusy} />}
      {isChat(t.kind) && <AllowList kind={t.kind} allowFrom={t.allowFrom ?? []} url={url} act={act} isBusy={isBusy} />}
    </div>
    <button className="btn btn-small" disabled={isBusy || cannotEnable} title={cannotEnable ? 'Connect the bot first' : undefined} onClick={() => { void act(url, { enabled: !t.enabled }); }}>{t.enabled ? 'Disable trigger' : 'Enable trigger'}</button>
    {t.kind === 'webhook' && <button className="btn btn-small" disabled={isBusy} onClick={() => onKey(t)}>{t.hasToken ? 'Replace webhook token' : 'Create webhook token'}</button>}
    {t.kind === 'app' && <button className="btn btn-small" disabled={isBusy} onClick={() => onKey(t)}>{t.hasToken ? 'Replace app key' : 'Create app key'}</button>}
    {!chat && t.kind !== 'app' && <button className="btn btn-small" disabled={isBusy || !t.enabled} onClick={() => { void act(`/api/agent-triggers/${enc(t.id)}/invoke`, {}); }}>Run now</button>}
  </li>;
}

function AddTrigger({ version, base, act, isBusy }: { version: number; base: string; act: Act; isBusy: boolean }) {
  const [kind, setKind] = useState<TriggerKind>('interval'); const [follow, setFollow] = useState<'production' | 'pinned'>('production');
  const [name, setName] = useState(''); const [text, setText] = useState(''); const [minutes, setMinutes] = useState(1440);
  const [event, setEvent] = useState<TriggerEvent>('git_commit'); const [ids, setIds] = useState('');
  const chat = isChat(kind); const isApp = kind === 'app';
  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const body = { kind, name, follow, ...(chat ? { allowFrom: splitIds(ids) } : isApp ? {} : { text }), ...(kind === 'interval' ? { intervalMinutes: minutes } : {}), ...(kind === 'event' ? { event } : {}) };
    void act(`${base}/triggers`, body).then(saved => { if (saved) { setName(''); setText(''); setIds(''); } });
  };
  return <form className="platform-form" onSubmit={handleSubmit}>
    <h3>Add a trigger</h3>
    <label>Name<input className="text-input" value={name} required maxLength={100} onChange={e => setName(e.target.value)} /></label>
    <label>Trigger type<select aria-label="Trigger type" className="text-input" value={kind} onChange={e => setKind(e.target.value as TriggerKind)}>{(Object.keys(KIND_LABEL) as TriggerKind[]).map(k => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}</select></label>
    <label>Version to run<select aria-label="Trigger version" className="text-input" value={follow} onChange={e => setFollow(e.target.value as 'production' | 'pinned')}><option value="production">Production version (follows promotions)</option><option value="pinned">Only v{version}</option></select></label>
    {kind === 'interval' && <label>Interval in minutes<input className="text-input" type="number" min={1} max={10080} value={minutes} onChange={e => setMinutes(Number(e.target.value))} required /></label>}
    {kind === 'event' && <label>When<select aria-label="Trigger event" className="text-input" value={event} onChange={e => setEvent(e.target.value as TriggerEvent)}>{TRIGGER_EVENTS.map(v => <option key={v} value={v}>{TRIGGER_EVENT_LABEL[v]}</option>)}</select></label>}
    {chat
      ? <label className="platform-wide">Allowed senders (optional now)<input aria-label="Allowed senders" className="text-input platform-code" value={ids} onChange={e => setIds(e.target.value)} placeholder={kind === 'telegram' ? '123456789' : 'D0123ABCD U0123ABCD'} /></label>
      : !isApp && <label className="platform-wide">Task<textarea aria-label="Trigger task" className="text-input" value={text} onChange={e => setText(e.target.value)} required rows={3} maxLength={12000} /></label>}
    {kind === 'event' && <p className="platform-help">The agent receives this task plus a description of what happened: the commit, the finished session, or the overnight summary. Checked every 15 seconds.</p>}
    {isApp && <p className="platform-help">Your application sends its own question and gets this agent's answer. Anyone using the application can reach the agent's tools, and steps that need approval still wait for you here. After saving, create a key, then enable the trigger.</p>}
    {chat && <p className="platform-help">Each message becomes the agent's task and the reply goes back to the same chat. After saving, connect the bot below, then enable the trigger.</p>}
    <div className="arch-actions"><button className="btn" disabled={isBusy}>Save disabled trigger</button></div>
  </form>;
}

export function DeploymentTriggers({ detail, reload }: Props) {
  const [hookKey, setHookKey] = useState<IssuedKey>(); const [error, setError] = useState(''); const [isBusy, setIsBusy] = useState(false);
  const base = `/api/agent-deployments/${enc(detail.deployment.id)}`;
  const version = detail.deployment.version;
  const act: Act = async (url, body) => { setIsBusy(true); setError(''); try { await request('POST', url, body); await reload(); return true; } catch (e) { setError((e as Error).message); return false; } finally { setIsBusy(false); } };
  const issueKey = async ({ id, kind }: AgentTrigger) => { setIsBusy(true); setError(''); try { const key = await request<{ token: string; path: string }>('POST', `/api/agent-triggers/${enc(id)}/key`, {}); setHookKey({ ...key, triggerId: id, kind: kind === 'app' ? 'app' : 'webhook' }); await reload(); } catch (e) { setError((e as Error).message); } finally { setIsBusy(false); } };
  return <>
    <p className="platform-help">Triggers run through the same queue and trace system as chat. By default a trigger follows production: it runs whichever version is promoted. Pin it to keep running this version. New triggers start disabled. Missed intervals coalesce into one attempt when the daemon is available.</p>
    <dl className="platform-definition">
      <div><dt>Run API</dt><dd><code>POST {base}/runs</code><p>Send {`{"text":"your task"}`} with your operator Bearer token.</p></dd></div>
      <div><dt>From your own application</dt><dd><code>POST /agent/apps/:id/runs</code><p>Add an <strong>Application</strong> trigger below to get a key that works for this agent only. Use it instead of the operator token.</p></dd></div>
      <div><dt>From coding agents</dt><dd><code>run_agent</code><p>Claude Code, Codex and other sessions connected to Waystation can call this agent by name with the Waystation MCP tools list_agents, run_agent and get_agent_run.</p></dd></div>
    </dl>
    <ul className="platform-resource-list">{detail.triggers.map(t => <TriggerRow key={t.id} trigger={t} version={version} base={base} act={act} isBusy={isBusy} onKey={trigger => { void issueKey(trigger); }} />)}</ul>
    {hookKey && <TriggerKeyNotice key={hookKey.token} issued={hookKey} onDismiss={() => setHookKey(undefined)} />}
    <AddTrigger version={version} base={base} act={act} isBusy={isBusy} />
    {error && <p className="arch-error" role="alert">{error}</p>}
  </>;
}
