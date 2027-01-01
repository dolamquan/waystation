import { useEffect, useState, type SetStateAction } from 'react';
import type { ArchitectureDocument, ArchitectureNode } from '../../../../shared/architecture.ts';
import { defaultResource, validateResource, type ResourceConfig, type RouterConfig } from '../../../../shared/agentResources.ts';
import { request } from '../../api.ts';
import { Icon } from '../Icon.tsx';
import { DraftNotice, useInspectorDraft } from './InspectorDraft.tsx';
import { AuthSecretPicker, NO_SAVED_SECRET, type AuthSecretChoice } from './AgentSecrets.tsx';

/** A pasted credential, or a link to a value saved in Secrets. */
export type ResourceSecret = string | AuthSecretChoice;

export function ResourceFields({ node, document, busy, save }: { node: ArchitectureNode; document: ArchitectureDocument; busy: boolean; save: (node: ArchitectureNode, secrets: Record<string, ResourceSecret>) => Promise<boolean> }) {
  const local = useInspectorDraft(`${document.id}:${node.id}`, { name: node.name, description: node.description, config: node.config ?? defaultResource(node.kind)!, schema: JSON.stringify(node.config && 'inputSchema' in node.config ? node.config.inputSchema : node.config && 'schema' in node.config ? node.config.schema : defaultResource(node.kind)?.type === 'tool' ? { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } : {}, null, 2) });
  const { name, description, config, schema } = local.draft;
  const setName = (name: string) => local.setDraft(d => ({ ...d, name }));
  const setDescription = (description: string) => local.setDraft(d => ({ ...d, description }));
  const setSchema = (schema: string) => local.setDraft(d => ({ ...d, schema }));
  const setConfig = (next: SetStateAction<ResourceConfig>) => local.setDraft(d => ({ ...d, config: typeof next === 'function' ? next(d.config) : next }));
  const [secret, setSecret] = useState(''); const [hasSecret, setHasSecret] = useState(false); const [savedSecret, setSavedSecret] = useState<AuthSecretChoice>(NO_SAVED_SECRET);
  const [sample, setSample] = useState(node.kind === 'tool' ? '{"text":"hello"}' : node.kind === 'router' ? '{"status":"approved"}' : node.kind === 'output' ? 'Example output' : '');
  const [testing, setTesting] = useState(false); const [result, setResult] = useState(''); const [error, setError] = useState('');
  const endpoint = `/api/architectures/${encodeURIComponent(document.id)}/nodes/${encodeURIComponent(node.id)}/resource`;
  const patch = (value: Record<string, unknown>) => setConfig(c => ({ ...c, ...value } as ResourceConfig));
  const usesSchema = config.type === 'tool' || (config.type === 'input' && config.format === 'json') || (config.type === 'output' && config.format === 'json');
  const schemaWas = JSON.stringify(node.config && 'inputSchema' in node.config ? node.config.inputSchema : node.config && 'schema' in node.config ? node.config.schema : config.type === 'tool' ? defaultResource('tool') && 'inputSchema' in defaultResource('tool')! ? (defaultResource('tool') as { inputSchema: unknown }).inputSchema : {} : {}, null, 2);
  const dirty = name !== node.name || description !== node.description || JSON.stringify(config) !== JSON.stringify(node.config) || !!secret || !!savedSecret.secretId || (usesSchema && schema !== schemaWas);
  useEffect(() => { let active = true; void request<{ credentials: { password: boolean; authorization: boolean } }>('GET', endpoint).then(r => { if (active) setHasSecret(r.credentials.password || r.credentials.authorization); }, () => {}); return () => { active = false; }; }, [endpoint]);
  const submit = async () => {
    if (local.conflict) return;
    setError('');
    try {
      const next = { ...config };
      if (usesSchema) { const parsed = JSON.parse(schema); if (next.type === 'tool') next.inputSchema = parsed; else if (next.type === 'input' || next.type === 'output') next.schema = parsed; }
      const validated = validateResource(node.kind, next);
      const credential: ResourceSecret | undefined = savedSecret.secretId ? savedSecret : secret || undefined;
      const saved = await save({ ...node, name, description, config: validated }, credential ? { [config.type === 'memory' ? 'password' : 'authorization']: credential } : {});
      if (saved) { local.commit(); if (credential) setHasSecret(true); setSecret(''); setSavedSecret(NO_SAVED_SECRET); setResult(''); }
    } catch (e) { setError((e as Error).message); }
  };
  const test = async () => {
    setTesting(true); setError(''); setResult('');
    try {
      let input: unknown = sample;
      if (config.type === 'tool' || config.type === 'router' || (config.type === 'output' && config.format === 'json')) input = JSON.parse(sample || '{}');
      const response = await request<{ result: unknown }>('POST', `${endpoint}/test`, { expectedRevision: document.revision, input, initialize: config.type === 'memory' && config.backend === 'postgres' }); setResult(JSON.stringify(response.result, null, 2));
    } catch (e) { setError((e as Error).message); } finally { setTesting(false); }
  };
  const destinations = document.nodes.filter(n => document.edges.some(e => e.source === node.id && e.target === n.id));
  const setRule = (index: number, value: Record<string, unknown>) => { if (config.type === 'router') patch({ rules: config.rules.map((r, i) => i === index ? { ...r, ...value } : r) }); };
  return <section className="arch-resource" aria-label={`${node.kind} configuration`}>
    <DraftNotice {...local} />
    <form className="arch-fields" onSubmit={e => { e.preventDefault(); void submit(); }}><h3>{node.kind[0].toUpperCase() + node.kind.slice(1)} configuration</h3>
      <label>Name<input className="text-input" value={name} maxLength={100} required onChange={e => setName(e.target.value)} /></label>
      <label className="arch-instructions">Description<textarea className="text-input" aria-label="Resource description" value={description} rows={2} maxLength={8000} onChange={e => setDescription(e.target.value)} /></label>
      <div className="arch-resource-grid">
        {config.type === 'memory' && <>
          <label>Storage backend<select aria-label="Storage backend" className="text-input" value={config.backend} onChange={e => patch(e.target.value === 'postgres' ? { backend: 'postgres', host: 'localhost', port: 5432, database: '', user: '', table: 'waystation_memory', tls: true } : { backend: 'sqlite' })}><option value="sqlite">SQLite · local persistent storage</option><option value="postgres">PostgreSQL</option></select></label>
          <label>Namespace<input className="text-input" value={config.namespace} maxLength={100} required onChange={e => patch({ namespace: e.target.value })} /></label>
          <label>Share memory<select aria-label="Share memory" className="text-input" value={config.scope} onChange={e => patch({ scope: e.target.value })}><option value="agent">Separate values per agent</option><option value="shared">Shared by connected agents</option></select></label>
          <label>Retention days<input className="text-input" type="number" min={1} max={3650} value={config.retentionDays} required onChange={e => patch({ retentionDays: Number(e.target.value) })} /></label>
          <label>Maximum entries<input className="text-input" type="number" min={1} max={1000} value={config.maxEntries} required onChange={e => patch({ maxEntries: Number(e.target.value) })} /></label>
          <label>Recent entries in context<input className="text-input" type="number" min={0} max={30} value={config.contextItems} required onChange={e => patch({ contextItems: Number(e.target.value) })} /></label>
          {config.backend === 'postgres' && <><label>Database host<input className="text-input" required value={config.host ?? ''} onChange={e => patch({ host: e.target.value })} /></label><label>Port<input className="text-input" type="number" required min={1} max={65535} value={config.port ?? 5432} onChange={e => patch({ port: Number(e.target.value) })} /></label><label>Database name<input className="text-input" required value={config.database ?? ''} onChange={e => patch({ database: e.target.value })} /></label><label>Database user<input className="text-input" required value={config.user ?? ''} onChange={e => patch({ user: e.target.value })} /></label><label>Memory table<input className="text-input" required value={config.table ?? ''} onChange={e => patch({ table: e.target.value })} /></label><label>TLS<select aria-label="TLS" className="text-input" value={config.tls === false ? 'off' : 'on'} onChange={e => patch({ tls: e.target.value === 'on' })}><option value="on">Verify server certificate</option><option value="off">Disabled · local development</option></select></label></>}
          <p>Recent values are loaded before a run. Successful conversations are saved here, and permitted agents can read and write individual keys.</p>
        </>}
        {config.type === 'tool' && <>
          <label>Implementation<select aria-label="Implementation" className="text-input" value={config.implementation} onChange={e => patch(e.target.value === 'http' ? { implementation: 'http', method: 'POST', url: '' } : { implementation: 'javascript', code: 'return { result: input.text };' })}><option value="javascript">Build a JavaScript function</option><option value="http">Call an HTTP endpoint</option></select></label>
          <label>Function name<input className="text-input" required pattern="[A-Za-z_][A-Za-z0-9_]{0,63}" value={config.functionName} onChange={e => patch({ functionName: e.target.value })} /></label>
          <label>Timeout (ms)<input className="text-input" type="number" min={100} max={30000} value={config.timeoutMs} required onChange={e => patch({ timeoutMs: Number(e.target.value) })} /></label>
          {config.implementation === 'http' ? <><label>HTTP method<select aria-label="HTTP method" className="text-input" value={config.method ?? 'POST'} onChange={e => patch({ method: e.target.value })}>{['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map(x => <option key={x}>{x}</option>)}</select></label><label className="arch-wide">Endpoint URL<input className="text-input" type="url" required value={config.url ?? ''} placeholder="https://your-service/api/search" onChange={e => patch({ url: e.target.value })} /></label><p>GET sends arguments as query parameters. Other methods send the validated arguments as JSON. Authorization is resolved by the daemon.</p></> : <><label className="arch-wide">JavaScript function body<textarea className="text-input arch-code" aria-label="JavaScript function body" rows={7} required maxLength={20000} value={config.code ?? ''} onChange={e => patch({ code: e.target.value })} spellCheck={false} /></label><p>Read arguments from <code>input</code> and return JSON. Runs in an isolated JavaScript interpreter with 32 MB memory and up to one second CPU time. No Node, network, or file access.</p></>}
        </>}
        {config.type === 'output' && <>
          <label>Destination<select aria-label="Destination" className="text-input" value={config.destination} onChange={e => patch({ destination: e.target.value, ...(e.target.value === 'file' ? { path: 'agent-results/{runId}.txt' } : e.target.value === 'webhook' ? { url: '' } : {}) })}><option value="dashboard">Run dashboard</option><option value="file">File in the project</option><option value="webhook">Webhook</option></select></label>
          <label>Output format<select aria-label="Output format" className="text-input" value={config.format} onChange={e => patch({ format: e.target.value })}><option value="text">Text</option><option value="json">JSON · validate against schema</option></select></label>
          {config.destination === 'file' && <label className="arch-wide">Project-relative file path<input className="text-input" required value={config.path ?? ''} onChange={e => patch({ path: e.target.value })} placeholder="agent-results/{runId}.json" /><small>Include {'{runId}'} so each run gets its own file (existing files are never overwritten). {'{date}'} adds today’s date, e.g. reports/{'{date}'}-{'{runId}'}.md.</small></label>}
          {config.destination === 'webhook' && <label className="arch-wide">Webhook URL<input className="text-input" type="url" required value={config.url ?? ''} onChange={e => patch({ url: e.target.value })} /></label>}
          <p>Connected output destinations receive the agent's final result. Invalid JSON fails the run before that destination receives it.</p>
        </>}
        {config.type === 'input' && <><label>Accepted input<select aria-label="Accepted input" className="text-input" value={config.format} onChange={e => patch({ format: e.target.value })}><option value="text">Text</option><option value="json">JSON · validate against schema</option></select></label><p>Input is validated before starting a connected agent.</p></>}
        {config.type === 'approval' && <><label className="arch-wide">Approval request<textarea className="text-input" aria-label="Approval request" required rows={3} value={config.message} onChange={e => patch({ message: e.target.value })} /></label><label>Decision timeout (minutes)<input className="text-input" type="number" min={1} max={120} required value={config.timeoutMinutes} onChange={e => patch({ timeoutMinutes: Number(e.target.value) })} /></label><p>The run pauses in Agent activity before delivering to downstream outputs. An operator can approve or reject it.</p></>}
        {config.type === 'router' && <div className="arch-wide arch-router-rules"><p>Match fields in the JSON result. Connect destination blocks before choosing them here.</p>{config.rules.map((rule, index) => <div className="arch-router-rule" key={index}><label>JSON field<input className="text-input" value={rule.field} placeholder="status" required onChange={e => setRule(index, { field: e.target.value })} /></label><label>Condition<select aria-label="Condition" className="text-input" value={rule.operator} onChange={e => setRule(index, { operator: e.target.value })}><option value="equals">Equals</option><option value="contains">Contains</option><option value="exists">Exists</option></select></label><label>Value<input className="text-input" value={rule.value} onChange={e => setRule(index, { value: e.target.value })} /></label><label>Destination<select aria-label="Destination" className="text-input" required value={rule.target} onChange={e => setRule(index, { target: e.target.value })}><option value="">Choose destination</option>{destinations.map(n => <option key={n.id} value={n.id}>{n.name}</option>)}</select></label><button className="icon-btn" type="button" aria-label={`Remove routing rule ${index + 1}`} onClick={() => patch({ rules: config.rules.filter((_, i) => i !== index) })}><Icon name="trash" size={15} /></button></div>)}<button className="btn btn-small" type="button" disabled={config.rules.length >= 20} onClick={() => patch({ rules: [...config.rules, { field: '', operator: 'equals', value: '', target: '' }] })}>Add routing rule</button><label>Fallback destination<select aria-label="Fallback destination" className="text-input" value={config.fallback} onChange={e => patch({ fallback: e.target.value })}><option value="">Finish without a downstream destination</option>{destinations.map(n => <option key={n.id} value={n.id}>{n.name}</option>)}</select></label></div>}
        {usesSchema && <label className="arch-wide">{config.type === 'tool' ? 'Tool input JSON schema' : 'JSON schema'}<textarea className="text-input arch-code" aria-label="Resource JSON schema" rows={6} value={schema} maxLength={16000} spellCheck={false} onChange={e => setSchema(e.target.value)} /></label>}
        {((config.type === 'memory' && config.backend === 'postgres') || (config.type === 'tool' && config.implementation === 'http') || (config.type === 'output' && config.destination === 'webhook')) && <><div className="arch-wide"><AuthSecretPicker project={document.project} value={savedSecret} onChange={setSavedSecret} autoSelect={false}
          kinds={config.type === 'memory' ? ['password'] : ['api-key', 'authorization']} label={config.type === 'memory' ? 'Password from Secrets' : 'Authorization from Secrets'}
          pasteLabel={hasSecret ? 'Keep the stored value, or paste a new one…' : 'Paste a value instead…'} /></div>
        {!savedSecret.secretId && <label className="arch-wide">{config.type === 'memory' ? 'Database password' : 'Authorization header'}{hasSecret ? ' · stored; leave blank to keep' : ''}<input className="text-input" aria-label="Resource secret" type="password" autoComplete="new-password" maxLength={8192} value={secret} onChange={e => setSecret(e.target.value)} placeholder={config.type === 'memory' ? 'Stored separately from the graph' : 'e.g. Bearer your-token'} /></label>}</>}
      </div><button className="btn btn-small" disabled={busy || testing || local.conflict || !dirty}>{busy ? 'Saving…' : 'Save resource'}</button>
    </form>
    <div className="arch-resource-test"><h3>Verify this resource</h3>{config.type !== 'memory' && config.type !== 'approval' && <label>Test input<textarea className="text-input arch-code" aria-label="Resource test input" rows={3} value={sample} onChange={e => setSample(e.target.value)} /></label>}<button className="btn btn-small" disabled={busy || testing || dirty || !node.config} onClick={() => { void test(); }}>{testing ? 'Testing…' : config.type === 'memory' ? config.backend === 'postgres' ? 'Initialize & test memory' : 'Test memory' : config.type === 'output' ? 'Deliver test output' : config.type === 'tool' ? 'Run tool test' : 'Test configuration'}</button>{dirty && <small>Save configuration before testing.</small>}{config.type === 'memory' && config.backend === 'postgres' && <p>Initializes the configured memory table if needed, then verifies an isolated write/read/delete.</p>}{result && <pre className="arch-test-output" aria-live="polite">{result}</pre>}{error && <p className="arch-error" role="alert">{error}</p>}</div>
  </section>;
}
