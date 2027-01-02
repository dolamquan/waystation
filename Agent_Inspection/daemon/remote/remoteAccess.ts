import type { TowerStore } from '../store/db.ts';
import { foundryHome } from '../foundry/config.ts';
import { readHubState } from '../foundry/helpers/hub.ts';
import { dispatcherRunning } from '../foundry/store.ts';
import { UserError } from '../userError.ts';
import { isRemoteRole } from './access.ts';
import { DeviceRegistry, type PairingOffer, type RemoteDevice } from './devices.ts';
import { RemoteGateway } from './gateway.ts';
import { TailnetNode, type TailnetOptions, type TailnetStatus } from './tailnet.ts';

/**
 * Remote access settings and the gateway's lifecycle. Off by default. Managed only from the desktop:
 * the gateway refuses every /api/remote route.
 */
export interface RemoteConfig {
  readonly enabled: boolean;
  /** The gateway listens on 127.0.0.1 at this port; built-in Tailscale, Tailscale Serve or a tunnel publishes it. */
  readonly port: number;
  /** Extra host names devices use, e.g. `my-pc.tail1234.ts.net` (built-in Tailscale adds its own). */
  readonly hostnames: readonly string[];
  /** Publish the gateway with built-in Tailscale instead of a separately installed app. */
  readonly tailnet: boolean;
}

export interface RemoteStatus {
  readonly config: RemoteConfig;
  readonly running: boolean;
  readonly error?: string;
  readonly devices: readonly RemoteDevice[];
  readonly pairing?: PairingOffer;
  readonly tailnet: TailnetStatus;
  /** Whether this build ships the built-in Tailscale helper. */
  readonly tailnetAvailable: boolean;
}

export const DEFAULT_REMOTE: RemoteConfig = { enabled: false, port: 4318, hostnames: [], tailnet: false };
const CONFIG_ID = 'remote_access';
const MAX_HOSTNAMES = 5;
const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/;
const MIN_PORT = 1024;
const MAX_PORT = 65_535;

type RemoteStore = Pick<TowerStore, 'loadRecords' | 'saveRecord' | 'deleteRecord' | 'audit'>;

/** Built-in Tailscale settings; leave out to run without it (tests, headless installs). */
export type RemoteTailnetOptions = Pick<TailnetOptions, 'binary' | 'stateDir' | 'hostname' | 'spawn'>;

export interface RemoteAccessOptions {
  readonly store: RemoteStore;
  readonly localHost: string;
  readonly localPort: number;
  readonly token: string;
  readonly tailnet?: RemoteTailnetOptions;
}

export function validateRemoteConfig(raw: unknown, localPort: number): RemoteConfig {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const port = body.port === undefined || body.port === '' ? DEFAULT_REMOTE.port : Number(body.port);
  if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) throw new UserError(`Choose a port between ${MIN_PORT} and ${MAX_PORT}.`);
  if (port === localPort) throw new UserError('The remote port must differ from Waystation\'s own port.');
  const rawHosts = Array.isArray(body.hostnames) ? body.hostnames : [];
  const hostnames = [...new Set(rawHosts.map((host) => String(host).trim().toLowerCase()).filter(Boolean))];
  if (hostnames.length > MAX_HOSTNAMES) throw new UserError(`At most ${MAX_HOSTNAMES} host names.`);
  const bad = hostnames.find((host) => !HOSTNAME.test(host));
  if (bad) throw new UserError(`"${bad}" is not a host name. Use one like my-pc.tail1234.ts.net, without https://.`);
  return { enabled: body.enabled === true, port, hostnames, tailnet: body.tailnet === true };
}

export class RemoteAccess {
  readonly devices: DeviceRegistry;
  private gateway?: RemoteGateway;
  private error?: string;
  private node?: TailnetNode;
  /** Port the running helper forwards to; a port change needs a new helper. */
  private nodePort?: number;

  constructor(private readonly options: RemoteAccessOptions) {
    this.devices = new DeviceRegistry(options.store);
  }

  config(): RemoteConfig {
    const saved = this.options.store.loadRecords<Partial<RemoteConfig> & { id: string }>('settings').find((record) => record.id === CONFIG_ID);
    if (!saved) return DEFAULT_REMOTE;
    const { id: _id, ...config } = saved;
    return { ...DEFAULT_REMOTE, ...config };
  }

  status(): RemoteStatus {
    return {
      config: this.config(),
      running: this.gateway !== undefined,
      ...(this.error ? { error: this.error } : {}),
      devices: this.devices.list(),
      ...this.pendingView(),
      tailnet: this.node?.status() ?? { state: 'off' },
      tailnetAvailable: Boolean(this.options.tailnet?.binary),
    };
  }

  /** Starts the gateway (and built-in Tailscale) when remote access is on. A failure is reported, never fatal. */
  async start(): Promise<void> {
    const config = this.config();
    if (!config.enabled) return;
    if (!this.gateway) await this.startGateway(config);
    if (this.gateway && config.tailnet) this.startNode(config.port);
  }

  async stop(): Promise<void> {
    await this.stopNode();
    await this.stopGateway();
  }

  async configure(raw: unknown): Promise<RemoteStatus> {
    const config = validateRemoteConfig(raw, this.options.localPort);
    this.options.store.saveRecord('settings', { id: CONFIG_ID, ...config });
    this.options.store.audit('remote_config', CONFIG_ID, config);
    // Built-in Tailscale keeps running across a save unless it is switched off or must move port.
    if (!config.enabled || !config.tailnet || this.nodePort !== config.port) await this.stopNode();
    await this.stopGateway();
    this.error = undefined;
    await this.start();
    return this.status();
  }

  /** Signs this station out of Tailscale and switches built-in Tailscale off. */
  async tailnetLogout(): Promise<RemoteStatus> {
    const node = this.node;
    if (!node || node.status().state === 'off') throw new UserError('Built-in Tailscale is not running.');
    await node.logout();
    this.node = undefined;
    this.nodePort = undefined;
    const config = { ...this.config(), tailnet: false };
    this.options.store.saveRecord('settings', { id: CONFIG_ID, ...config });
    this.options.store.audit('remote_tailnet_logout', CONFIG_ID, {});
    this.gateway?.setHostnames(config.hostnames);
    return this.status();
  }

  startPairing(rawRole: unknown): PairingOffer {
    const role = rawRole === undefined ? 'triage' : rawRole;
    if (!isRemoteRole(role)) throw new UserError('Choose View, Triage or Full for the device.');
    const offer = this.devices.startPairing(role);
    this.options.store.audit('remote_pairing_started', CONFIG_ID, { role });
    return offer;
  }

  cancelPairing(): void {
    this.devices.cancelPairing();
  }

  revoke(id: string): void {
    this.devices.revoke(id);
    this.gateway?.disconnect(id);
    this.options.store.audit('remote_revoke', id, {});
  }

  setRole(id: string, rawRole: unknown): RemoteDevice {
    if (!isRemoteRole(rawRole)) throw new UserError('Choose View, Triage or Full for the device.');
    const device = this.devices.setRole(id, rawRole);
    // Live connections were authorised under the old role.
    this.gateway?.disconnect(id);
    this.options.store.audit('remote_role', id, { role: rawRole });
    return device;
  }

  /** Host names the gateway answers to: the configured ones plus built-in Tailscale's, once known. */
  private hostnames(config: RemoteConfig): readonly string[] {
    const dnsName = this.node?.status().dnsName;
    return dnsName ? [...new Set([...config.hostnames, dnsName])] : config.hostnames;
  }

  private async startGateway(config: RemoteConfig): Promise<void> {
    const gateway = new RemoteGateway({
      helperPort: () => (dispatcherRunning(foundryHome()) ? readHubState(foundryHome())?.port : undefined),
      devices: this.devices,
      localHost: this.options.localHost,
      localPort: this.options.localPort,
      token: this.options.token,
      hostnames: this.hostnames(config),
      audit: (action, target, detail) => this.options.store.audit(action, target, detail),
    }, config.port);
    try {
      await gateway.start();
      this.gateway = gateway;
      this.error = undefined;
    } catch (error) {
      this.error = `Remote access could not start on port ${config.port}: ${(error as Error).message}`;
    }
  }

  private async stopGateway(): Promise<void> {
    const gateway = this.gateway;
    this.gateway = undefined;
    await gateway?.stop();
  }

  private startNode(port: number): void {
    if (this.node) return;
    const tailnet = this.options.tailnet;
    const node = new TailnetNode({
      binary: tailnet?.binary,
      stateDir: tailnet?.stateDir ?? '',
      hostname: tailnet?.hostname ?? 'waystation',
      spawn: tailnet?.spawn,
      target: `127.0.0.1:${port}`,
      onChange: (status) => {
        if (status.dnsName) this.gateway?.setHostnames(this.hostnames(this.config()));
      },
    });
    this.node = node;
    this.nodePort = port;
    node.start();
  }

  private async stopNode(): Promise<void> {
    const node = this.node;
    this.node = undefined;
    this.nodePort = undefined;
    await node?.stop();
  }

  private pendingView(): { pairing?: PairingOffer } {
    const pairing = this.devices.pendingOffer();
    return pairing ? { pairing } : {};
  }
}
