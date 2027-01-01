import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, isRemote, type PairingOffer, type RemoteRole, type RemoteStatus } from '../api.ts';
import { timeAgo } from '../format.ts';
import { Confirm } from './Modal.tsx';
import { Icon } from './Icon.tsx';
import { QrCode } from './QrCode.tsx';

type Notify = (text: string, kind?: 'ok' | 'error') => void;

const ROLES: ReadonlyArray<readonly [RemoteRole, string, string]> = [
  ['view', 'View only', 'See agents, their activity (including anything they print), usage and history.'],
  ['triage', 'Triage', 'Also review diffs, approve or deny tool calls, answer questions, message, interrupt and stop agents. Approving and messaging can make agents run commands: treat this device like your keys.'],
  ['full', 'Full control', 'Everything, including terminals, files and launching agents. Only for devices you fully trust.'],
];
const ROLE_NAME: Record<RemoteRole, string> = { view: 'View only', triage: 'Triage', full: 'Full control' };
const POLL_MS = 2500;
/** Built-in Tailscale states that change on their own (sign-in, approval, start-up, retry). */
const SETTLING = new Set(['starting', 'needs-login', 'needs-approval', 'error']);

function secondsLeft(offer: PairingOffer, now: number): number {
  return Math.max(0, Math.round((offer.expiresAt - now) / 1000));
}

/** The address devices open: built-in Tailscale's name first, then a configured one. */
function deviceUrlOf(status: RemoteStatus | undefined): string | undefined {
  const host = status?.tailnet.dnsName ?? status?.config.hostnames[0];
  return host ? `https://${host}` : undefined;
}

type TailnetCardProps = {
  readonly status: RemoteStatus;
  readonly busy: boolean;
  readonly onTurnOn: () => void;
  readonly onTurnOff: () => void;
  readonly onSignOut: () => void;
  readonly notify: Notify;
};

/** Built-in Tailscale: one button to start, the sign-in link, then the address and a QR code. */
function TailnetCard({ status, busy, onTurnOn, onTurnOff, onSignOut, notify }: TailnetCardProps) {
  const { tailnet, config } = status;
  const on = config.enabled && config.tailnet;
  const url = tailnet.dnsName ? `https://${tailnet.dnsName}` : undefined;
  const copy = () => {
    if (!url || !navigator.clipboard) { notify('Clipboard access is unavailable here. Select the address instead.', 'error'); return; }
    void navigator.clipboard.writeText(url).then(() => notify('Address copied'), () => notify('Could not copy the address.', 'error'));
  };

  if (!status.tailnetAvailable) {
    return <p className="remote-note">Built-in Tailscale is not part of this build. Publish the gateway with your own Tailscale Serve or tunnel under <strong>Advanced</strong> below.</p>;
  }
  if (!on) {
    const manual = config.enabled;
    return (
      <div className="remote-connect">
        <p>
          {manual ? <>Remote access is on through your own Tailscale Serve or tunnel. Switch to built-in Tailscale and Waystation joins your private network by itself: no Tailscale app or commands needed on this computer.</>
            : <>Waystation joins your private Tailscale network as its own device. Nothing is opened to the internet, and only devices signed into your Tailscale account can reach it.</>}
        </p>
        <div><button className="btn btn-go" disabled={busy} onClick={onTurnOn}><Icon name="power" size={15} />{manual ? 'Switch to built-in Tailscale' : 'Turn on remote access'}</button></div>
      </div>
    );
  }

  return (
    <div className="remote-connect" aria-live="polite">
      {tailnet.state === 'starting' && <p className="remote-state"><span className="remote-spinner" aria-hidden="true" />Connecting to Tailscale…</p>}
      {tailnet.state === 'needs-login' && (
        <>
          <p className="remote-state"><strong>Sign in to Tailscale</strong> to put this station on your private network. Use the same account as the Tailscale app on your phone.</p>
          {tailnet.authUrl
            ? <div><a className="btn btn-go" href={tailnet.authUrl} target="_blank" rel="noopener noreferrer"><Icon name="external" size={15} />Sign in to Tailscale</a></div>
            : <p className="remote-state"><span className="remote-spinner" aria-hidden="true" />Getting a sign-in link…</p>}
        </>
      )}
      {tailnet.state === 'needs-approval' && <p className="remote-state">Signed in. Approve <strong>this device</strong> in the Tailscale admin console to finish.</p>}
      {tailnet.state === 'error' && <p className="form-error" role="alert">{tailnet.message ?? 'Built-in Tailscale stopped.'}</p>}
      {(tailnet.state === 'unavailable' || tailnet.state === 'stopped') && <p className="remote-state">{tailnet.message ?? 'Built-in Tailscale is not running.'}</p>}
      {tailnet.state === 'running' && url && (
        <div className="remote-ready">
          <QrCode value={url} label={`QR code for ${url}`} />
          <div className="remote-ready-text">
            <p className="remote-state"><span className="remote-live-dot" aria-hidden="true" />Connected{tailnet.loginName ? <> as <strong>{tailnet.loginName}</strong></> : null}</p>
            <div className="remote-address"><code>{url}</code><button className="btn btn-small btn-ghost" onClick={copy}><Icon name="copy" size={14} />Copy</button></div>
            <p>Scan with your phone’s camera, or open the address. The phone needs the Tailscale app, signed in with the same account; then pair it below.</p>
          </div>
        </div>
      )}
      <div className="remote-connect-actions">
        {tailnet.state === 'running' && <button className="btn btn-small btn-ghost" disabled={busy} onClick={onSignOut}>Sign out of Tailscale</button>}
        <button className="btn btn-small btn-ghost" disabled={busy} onClick={onTurnOff}>Turn off remote access</button>
      </div>
    </div>
  );
}

interface RemoteAccessPanelProps {
  readonly notify: Notify;
}

/** Desktop only: switch remote access on, pair devices, and manage what each may do. */
export function RemoteAccessPanel({ notify }: RemoteAccessPanelProps) {
  const [status, setStatus] = useState<RemoteStatus>();
  const [enabled, setEnabled] = useState(false);
  const [useTailnet, setUseTailnet] = useState(true);
  const [port, setPort] = useState('4318');
  const [hostnames, setHostnames] = useState('');
  const [role, setRole] = useState<RemoteRole>('triage');
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [revoking, setRevoking] = useState<{ id: string; name: string }>();
  const [signingOut, setSigningOut] = useState(false);
  const remote = isRemote();

  const load = useCallback(async (resetForm: boolean) => {
    try {
      const { remote: reply } = await api.remoteStatus();
      // A daemon older than this page reports no built-in Tailscale.
      const next: RemoteStatus = { ...reply, tailnet: reply.tailnet ?? { state: 'off' }, tailnetAvailable: reply.tailnetAvailable ?? false };
      setStatus(next);
      if (resetForm) {
        setEnabled(next.config.enabled);
        setUseTailnet(next.config.tailnet || (!next.config.enabled && next.tailnetAvailable));
        setPort(String(next.config.port));
        setHostnames(next.config.hostnames.join('\n'));
      }
    } catch (error) {
      notify((error as Error).message, 'error');
    }
  }, [notify]);

  useEffect(() => { if (!remote) void load(true); }, [load, remote]);
  // Watch while a code is on offer (for the device to appear) and while Tailscale is signing in or starting.
  const pairing = status?.pairing;
  const settling = Boolean(status?.config.tailnet && SETTLING.has(status.tailnet.state));
  useEffect(() => {
    if (!pairing && !settling) return undefined;
    const timer = setInterval(() => { setNow(Date.now()); void load(false); }, POLL_MS);
    return () => clearInterval(timer);
  }, [pairing, settling, load]);

  if (remote) return null;

  const run = async (action: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    try {
      await action();
      if (done) notify(done);
      await load(true);
    } catch (error) {
      notify((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const hostList = () => hostnames.split(/[\s,]+/).map((host) => host.trim()).filter(Boolean);
  const apply = (next: { enabled: boolean; tailnet: boolean }, done?: string) => run(async () => {
    const { remote: saved } = await api.remoteConfigure({ ...next, port: Number(port), hostnames: hostList() });
    if (saved.error) throw new Error(saved.error);
  }, done);

  const save = (event: FormEvent) => {
    event.preventDefault();
    void apply({ enabled, tailnet: useTailnet }, enabled ? 'Remote access settings saved' : 'Remote access is off');
  };

  const deviceUrl = deviceUrlOf(status);
  // With built-in Tailscale, a code is only useful once this station is on the tailnet.
  // A saved built-in choice in a build without Tailscale counts as your own Serve or tunnel.
  const usesTailnet = Boolean(status?.config.tailnet && status.tailnetAvailable);
  const canPair = Boolean(status?.running && (!usesTailnet || status.tailnet.state === 'running'));

  return (
    <section className="ops-section workspace-panel remote-access" aria-labelledby="remote-access-title">
      <div className="remote-access-head">
        <h2 id="remote-access-title">Remote access</h2>
        <span className={`status-pill ${status?.running ? 'status-active' : ''}`}>{status?.running ? 'On' : 'Off'}</span>
      </div>
      <p className="remote-access-intro">Open this station from your phone, tablet or another computer, on any Wi‑Fi or mobile connection. It stays private to your own devices.</p>
      {status?.error && <p className="form-error" role="alert">{status.error}</p>}

      {status && (
        <TailnetCard status={status} busy={busy} notify={notify}
          onTurnOn={() => void apply({ enabled: true, tailnet: true })}
          onTurnOff={() => void apply({ enabled: false, tailnet: status.config.tailnet }, 'Remote access is off')}
          onSignOut={() => setSigningOut(true)} />
      )}

      {canPair && (
        <div className="remote-pairing">
          <h3>Pair a device</h3>
          {pairing ? (
            <div className="remote-code" role="status">
              <div className="remote-code-body">
                {deviceUrl && <QrCode value={deviceUrl} size={128} label={`QR code for ${deviceUrl}`} />}
                <div className="remote-code-text">
                  <span className="remote-code-value" aria-label={`Pairing code ${pairing.code.split('').join(' ')}`}>{pairing.code}</span>
                  <p>On the device, open {deviceUrl ? <code>{deviceUrl}</code> : 'your Tailscale address'} and enter this code. It allows <strong>{ROLE_NAME[pairing.role]}</strong> and expires in {secondsLeft(pairing, now)} s.</p>
                </div>
              </div>
              <button className="btn btn-small btn-ghost" disabled={busy} onClick={() => void run(() => api.remoteCancelPair())}>Cancel</button>
            </div>
          ) : (
            <div className="remote-pair-start">
              <fieldset className="remote-roles">
                <legend>What may it do?</legend>
                {ROLES.map(([value, label, hint]) => (
                  <label key={value} className={`remote-role ${role === value ? 'remote-role-on' : ''}`}>
                    <input type="radio" name="remote-role" value={value} checked={role === value} onChange={() => setRole(value)} />
                    <span><strong>{label}</strong><small>{hint}</small></span>
                  </label>
                ))}
              </fieldset>
              <button className="btn" disabled={busy} onClick={() => void run(() => api.remotePair(role))}><Icon name="plus" size={15} />Show a pairing code</button>
            </div>
          )}
        </div>
      )}

      <div className="remote-devices">
        <h3>Paired devices</h3>
        {!status?.devices.length && <p className="remote-empty">No devices yet.</p>}
        <ul className="ops-list">
          {status?.devices.map((device) => (
            <li key={device.id} className="ops-row remote-device">
              <div className="ops-row-main"><strong>{device.name}</strong><small>Last used {timeAgo(device.lastSeenAt, now)} · paired {new Date(device.createdAt).toLocaleDateString()}</small></div>
              <select className="sort-select" value={device.role} aria-label={`Access for ${device.name}`} disabled={busy}
                onChange={(e) => void run(() => api.remoteSetRole(device.id, e.target.value as RemoteRole), `${device.name} now has ${ROLE_NAME[e.target.value as RemoteRole]}`)}>
                {ROLES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
              <button className="btn btn-small btn-danger" disabled={busy} onClick={() => setRevoking({ id: device.id, name: device.name })}>Remove</button>
            </li>
          ))}
        </ul>
      </div>

      <details className="remote-advanced">
        <summary>Advanced: your own Tailscale Serve or tunnel</summary>
        <p className="remote-access-intro">
          Waystation’s gateway listens on this machine only. Instead of built-in Tailscale you can publish it yourself, for example with <a href="https://tailscale.com/kb/1312/serve" target="_blank" rel="noopener noreferrer">Tailscale Serve</a>: run <code>tailscale serve --bg {port || '4318'}</code>, then enter the machine’s name below.
        </p>
        <form className="remote-access-form" onSubmit={save}>
          <label className="check-field"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /><span>Turn on remote access</span></label>
          <label className="check-field"><input type="checkbox" checked={useTailnet} disabled={!status?.tailnetAvailable && !useTailnet} onChange={(e) => setUseTailnet(e.target.checked)} /><span>Use built-in Tailscale</span></label>
          <label className="field"><span>Gateway port (on this machine)</span><input className="text-input" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value)} /></label>
          <label className="field"><span>Other host names your devices use</span>
            <textarea className="text-input" rows={2} value={hostnames} onChange={(e) => setHostnames(e.target.value)} placeholder="my-pc.tail1234.ts.net" spellCheck={false} />
          </label>
          <div className="remote-access-actions"><button className="btn btn-go" type="submit" disabled={busy}>Save</button></div>
        </form>
      </details>

      {revoking && (
        <Confirm
          title={`Remove ${revoking.name}?`}
          body="It is disconnected at once and must be paired again to reach this station."
          confirmLabel="Remove device"
          danger
          onConfirm={() => void run(() => api.remoteRevoke(revoking.id), `${revoking.name} removed`)}
          onClose={() => setRevoking(undefined)}
        />
      )}
      {signingOut && (
        <Confirm
          title="Sign out of Tailscale?"
          body="This station leaves your Tailscale network and remote access through it stops. Paired devices stay paired; turning it on again asks you to sign in."
          confirmLabel="Sign out"
          danger
          onConfirm={() => void run(() => api.remoteTailnetLogout(), 'Signed out of Tailscale')}
          onClose={() => setSigningOut(false)}
        />
      )}
    </section>
  );
}
