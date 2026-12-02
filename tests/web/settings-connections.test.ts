import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { BridgeResult, ConnectionsStatus } from '@pantheon/protocol';
import { find, mount as host, named, nodes, text, unmountAll } from './web-hook-host.js';
import { zh } from './i18n-setup.js';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
import { ConnectionsPage } from '@/screens/settings/ConnectionsPage';

const signedIn: ConnectionsStatus['github'] = {
  state: 'signed_in',
  installed: true,
  signed_in: true,
  account: 'octo-dev',
  host: 'github.com',
  scopes: ['repo', 'workflow'],
};

let githubAnswer: Promise<BridgeResult<unknown>> | BridgeResult<unknown> | null = null;
const bridge = {
  methods: [] as string[],
  githubQueries: [] as (Record<string, string> | undefined)[],
  query: vi.fn(async (method: string, params?: Record<string, string>) => {
    bridge.methods.push(method);
    if (method === 'connections.status') bridge.githubQueries.push(params);
    return githubAnswer ?? { ok: true as const, value: { github: signedIn } };
  }),
};

const CONNECTED = zh('settings.connections.githubConnected');
async function mount(body: () => ReactNode) {
  const h = host(body);
  await h.flush();
  return h;
}
const row = (tree: ReactNode, name: string) =>
  find(tree, (n) => n.props.role === 'group' && n.props['aria-label'] === name);
/** The hover name of the service mark in the row, drawn through its components. */

beforeEach(() => {
  githubAnswer = null;
  bridge.methods = [];
  bridge.githubQueries = [];
  vi.stubGlobal('window', { pantheon: bridge });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('connections page', () => {
  it('lists the services and leaves the runtimes to their own page', async () => {
    const h = await mount(() => ConnectionsPage());
    const services = nodes(h.value)
      .filter((n) => typeof n.type === 'function' && /Row$/.test(n.type.name))
      .map((n) => n.props.service ?? 'github');
    expect(services).toEqual(['github', 'huggingface', 'cloudflare']);
    expect(bridge.methods).toEqual(['connections.status']);
  });
});

describe('connections page github row', () => {
  // The host draws only the page's own function, so the row component is drawn here.
  const github = (tree: ReactNode) => {
    const shared = named(tree, 'GithubRow');
    return row((shared.type as (props: unknown) => ReactNode)(shared.props), 'GitHub');
  };
  const dot = (tree: ReactNode) => find(github(tree), (n) => n.props['data-s'] !== undefined);
  const account = (tree: ReactNode) =>
    text(find(github(tree), (n) => n.props.className === 'cn-acct'));

  it('shows the signed-in account and host without its scopes', async () => {
    const h = await mount(() => ConnectionsPage());
    expect(dot(h.value).props['data-s']).toBe('ok');
    expect(account(h.value)).toBe(`${CONNECTED}octo-devgithub.com`);
    expect(text(github(h.value))).not.toContain('repo');
    expect(bridge.githubQueries).toEqual([{}]);
  });
});
