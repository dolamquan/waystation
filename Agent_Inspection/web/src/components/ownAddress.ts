import type { RemoteStatus } from '../api.ts';

/** Where other computers reach this one, if they can. */
export function ownAddress(remote: Pick<RemoteStatus, 'config' | 'running' | 'tailnet'>): string | undefined {
  const { config, running, tailnet } = remote;
  if (!config.enabled || !running) return undefined;
  const host = config.tailnet ? (tailnet?.state === 'running' ? tailnet.dnsName : undefined) : config.hostnames[0];
  return host ? `https://${host}` : undefined;
}
