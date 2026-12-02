import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { BridgeResult, DeviceListItem } from '@pantheon/protocol';
import { type HookHost, find, mount, nodes, text, unmountAll } from './web-hook-host.js';
import { FakeDocument } from './web-fake-dom.js';
import { zh, zhf } from './i18n-setup.js';
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
import { DevicesSummary } from '@/components/DevicesSummary';
import { useBoard } from '@/data/board';
import { useSettingsView } from '@/screens/settings/view';

const checkedAt = new Date().toISOString();
const thisMachine: DeviceListItem = {
  id: 'local',
  name: 'workstation',
  labels: [],
  online: true,
  checked_at: checkedAt,
  os: 'macos',
  os_version: '26.1',
  arch: 'arm64',
  cpus: 12,
  runtimes: {},
  tools: {},
  load: {
    active_sessions: [
      { id: 's1', title: 'Fix login', runtime: 'claude', started_at: checkedAt },
      { id: 's2', title: 'Tidy docs', runtime: 'codex', started_at: checkedAt },
    ],
  },
};
const unreachable: DeviceListItem = {
  id: 'pi5',
  name: 'pi5',
  ssh: 'pi5.lan',
  labels: [],
  online: false,
  error: 'ssh: connect to host pi5.lan port 22: Operation timed out',
  checked_at: checkedAt,
  runtimes: {},
  tools: {},
  config: { ssh: 'pi5.lan' },
  load: { active_sessions: [] },
};

let devices: DeviceListItem[] = [];
let failing = false;
const queries: string[] = [];
const bridge = {
  async query(method: string): Promise<BridgeResult<unknown>> {
    queries.push(method);
    if (failing) return { ok: false, error: { code: 'ipc_failed', message: 'daemon offline' } };
    return method === 'device.list'
      ? { ok: true, value: devices }
      : { ok: false, error: { code: 'unknown_route', message: method } };
  },
};
let doc: FakeDocument;

const ONLINE = zh('settings.devices.online');
const OFFLINE = zh('settings.devices.offline');
async function summary() {
  const h = mount(() => DevicesSummary());
  await h.flush();
  return h;
}
const tree = (h: HookHost<any>) => h.value as ReactNode;
const trigger = (t: ReactNode, online = 1) =>
  find(
    t,
    (n) => n.props['aria-label'] === zhf('components.devicesSummary.summary', { online, total: 2 }),
  );
const rows = (t: ReactNode) => nodes(t).filter((n) => n.type === 'li');
const status = (t: ReactNode) =>
  find(t, (n) => n.props.role === 'img').props['aria-label'] as string;
async function openPopover(h: HookHost<any>) {
  find(tree(h), (n) => typeof n.props.onOpenChange === 'function').props.onOpenChange(true);
  await h.flush();
  return tree(h);
}

beforeEach(() => {
  queries.length = 0;
  failing = false;
  useBoard.setState({ events: [], resync: 0 });
  doc = new FakeDocument();
  vi.stubGlobal('window', { pantheon: bridge });
  vi.stubGlobal('document', doc);
  useSettingsView.setState({ open: false, page: 'general' });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('title bar device summary', () => {
  it('counts the online devices, and lists each with its state and sessions', async () => {
    devices = [thisMachine, unreachable];
    const h = await summary();
    expect(text(trigger(tree(h)).props.children)).toBe('1');
    expect(doc.documentElement.hasAttribute('data-title-devices')).toBe(true);
    const shown = rows(await openPopover(h));
    expect(shown).toHaveLength(2);
    expect(text(shown[0])).toContain(zh('settings.devices.thisMac'));
    expect(text(shown[0])).toContain(zhf('components.devicesSummary.sessions', { count: 2 }));
    expect(text(shown[0])).toContain('arm64');
    expect(status(shown[0])).toBe(ONLINE);
    expect(text(shown[1])).toContain('pi5');
    expect(text(shown[1])).toContain(OFFLINE);
    expect(status(shown[1])).toBe(OFFLINE);
  });
});
