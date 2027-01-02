import { expect, test } from 'vitest';
import { ownAddress } from '../../web/src/components/ownAddress.ts';

const config = { enabled: true, port: 4318, hostnames: [] as string[], tailnet: true };
const tailnet = { state: 'running', dnsName: 'my-computer.tail1234.ts.net' } as const;

test('shows the built-in Tailscale address once it is connected', () => {
  expect(ownAddress({ config, running: true, tailnet })).toBe('https://my-computer.tail1234.ts.net');
  expect(ownAddress({ config, running: true, tailnet: { state: 'needs-login' } })).toBeUndefined();
});

test('shows the owner’s own address when they publish Waystation themselves', () => {
  const own = { ...config, tailnet: false, hostnames: ['station.example'] };
  expect(ownAddress({ config: own, running: true, tailnet: { state: 'off' } })).toBe('https://station.example');
  expect(ownAddress({ config: { ...own, hostnames: [] }, running: true, tailnet: { state: 'off' } })).toBeUndefined();
});

test('shows no address while remote access is off', () => {
  expect(ownAddress({ config: { ...config, enabled: false }, running: false, tailnet })).toBeUndefined();
  expect(ownAddress({ config, running: false, tailnet })).toBeUndefined();
});
