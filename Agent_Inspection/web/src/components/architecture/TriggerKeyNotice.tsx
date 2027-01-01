import { useEffect, useState } from 'react';
import { request } from '../../api.ts';

export interface IssuedKey { readonly kind: 'webhook' | 'app'; readonly triggerId: string; readonly token: string; readonly path: string }

/** The address callers use. Hosted workspaces publish triggers under /hooks/<organization>; the worker's own path is private there. */
function useEndpoint({ kind, triggerId, path }: IssuedKey): string {
  const hosted = location.pathname.startsWith('/hosted');
  const [organization, setOrganization] = useState<string>();
  useEffect(() => {
    if (!hosted) return;
    let active = true;
    void request<{ organization: { id: string } | null }>('GET', '/api/hosted/session').then(s => { if (active) setOrganization(s.organization?.id); }, () => { /* The placeholder below stays visible. */ });
    return () => { active = false; };
  }, [hosted]);
  return `${location.origin}${hosted ? `/hooks/${organization ?? '<organization-id>'}/${triggerId}${kind === 'app' ? '/runs' : ''}` : path}`;
}

/** Shows a new token once, with what the caller needs to use it. */
export function TriggerKeyNotice({ issued, onDismiss }: { readonly issued: IssuedKey; readonly onDismiss: () => void }) {
  const endpoint = useEndpoint(issued);
  const isApp = issued.kind === 'app';
  return <div className="platform-webhook-key">
    <h3>{isApp ? 'Save this app key' : 'Save this webhook token'}</h3>
    <p>{isApp
      ? 'Shown once. Your application sends it as an Authorization: Bearer header with its own question. It can only ask this agent and read its own answers. Keep it on a server, never in a web page or mobile app. Replacing it revokes the previous key.'
      : "Shown once. Send it as an Authorization: Bearer header to this endpoint. It can only invoke this trigger's saved task. Add ?wait=60 to receive the agent's answer in the response. Replacing it revokes the previous token."}</p>
    <code>{endpoint}</code>
    {isApp && <pre className="platform-code platform-key-example">{`POST ${endpoint}?wait=60\nAuthorization: Bearer <app key>\nContent-Type: application/json\n\n{"input":"Your question"}`}</pre>}
    <label>{isApp ? 'App key' : 'Webhook token'}<input className="text-input platform-code" readOnly value={issued.token} onFocus={e => e.target.select()} /></label>
    <button className="btn btn-small" onClick={onDismiss}>Dismiss {isApp ? 'key' : 'token'}</button>
  </div>;
}
