import type { Config, VendorName } from '../../daemon/foundry/config.ts';
import { Dispatcher } from '../../daemon/foundry/dispatcher.ts';
import { approvalHash, type Ticket } from '../../daemon/foundry/pipeline.ts';
import { publishers, type Publisher } from '../../daemon/foundry/publisher.ts';
import { Store } from '../../daemon/foundry/store.ts';
import { FakeSandbox, FakeVendor, makeRemote, testConfig } from './helpers.ts';

/** What an agent leaves behind when its plan runs out before it starts. */
export const NOTHING = Buffer.alloc(0);

export interface World {
  readonly store: Store; readonly sandbox: FakeSandbox; readonly config: Config; readonly remote: string;
  readonly codex: FakeVendor; readonly claude: FakeVendor; readonly clock: { now: number };
  readonly dispatcher: Dispatcher;
  restart(): Dispatcher;
  add(over?: Partial<Pick<Ticket, 'title' | 'repo'>>): Ticket;
  /** Runs the pipeline until nothing is due. */
  settle(dispatcher?: Dispatcher): Promise<void>;
}

export interface WorldOptions {
  sandbox?: FakeSandbox;
  codex?: FakeVendor;
  claude?: FakeVendor;
  files?: Record<string, string>;
  publisher?: Publisher;
  /** Judge and merge finished work. Off unless a test is about that. */
  repo?: Partial<Config['repos'][number]>;
}

export function world(options: WorldOptions = {}): World {
  const { remote } = makeRemote(options.files);
  const plain = testConfig(remote);
  const config = { ...plain, repos: plain.repos.map(repo => ({ ...repo, ...options.repo })) };
  const store = new Store(':memory:');
  const sandbox = options.sandbox ?? new FakeSandbox();
  const codex = options.codex ?? new FakeVendor('codex');
  const claude = options.claude ?? new FakeVendor('claude');
  const clock = { now: 1_000_000 };
  const restart = (): Dispatcher => new Dispatcher({
    store, log: () => undefined, vendors: new Map<VendorName, FakeVendor>([['codex', codex], ['claude', claude]]),
    stages: { config, sandbox, publisherFor: options.publisher ? () => options.publisher! : publishers(config), now: () => clock.now },
  });
  const dispatcher = restart();
  return {
    store, sandbox, config, remote, codex, claude, clock, dispatcher, restart,
    add(over = {}) {
      const input = { repo: 'me/pilot', title: 'Add b', body: 'Add b.txt', acceptance: ['b.txt exists'], ...over };
      const { id } = store.addTicket(input, clock.now);
      return store.applyEvent(id, { kind: 'approve', hash: approvalHash(input) }, clock.now);
    },
    async settle(target = dispatcher) {
      for (let step = 0; step < 12; step += 1) { await target.tick(); await target.idle(); }
    },
  };
}
