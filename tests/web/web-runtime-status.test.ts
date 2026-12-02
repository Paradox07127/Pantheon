import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeStatus } from '@pantheon/protocol';
import { mount, unmountAll } from './web-hook-host.js';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
import { unavailableReason, useRuntimeStatus } from '@/data/runtime-status';
import { zh, zhf } from './i18n-setup.js';

const rs = (id: string) => zh(`data.runtimeStatus.${id}`);

const status = (extra: Partial<RuntimeStatus> = {}): RuntimeStatus => ({
  runtime: 'claude',
  enabled: true,
  installed: true,
  version: '2.1.312',
  min_version: '2.1.312',
  version_ok: true,
  auth: { state: 'ok' },
  checked_at: '2026-11-11T00:00:00.000Z',
  ...extra,
});

afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('runtime unavailable reason', () => {
  it.each([
    [
      'not installed',
      status({ installed: false, version: null, version_ok: null }),
      rs('notInstalled'),
    ],
    [
      'too old',
      status({ version: '2.0.0', version_ok: false }),
      zhf('data.runtimeStatus.versionBelow', { version: '2.1.312' }),
    ],
    ['logged out', status({ auth: { state: 'logged_out' } }), rs('loggedOut')],
    [
      'on another channel',
      status({ auth: { state: 'unsupported_channel' } }),
      rs('notSubscription'),
    ],
  ])('names why a runtime %s cannot start a session', (_, given, reason) => {
    expect(unavailableReason(given)).toBe(reason);
  });
});

describe('runtime status read', () => {
  it('reads on mount, again every five minutes, and checks again on refresh', async () => {
    vi.useFakeTimers();
    const query = vi.fn(async () => ({
      ok: true as const,
      value: [
        status({ runtime: 'claude', installed: false, version: null, version_ok: null }),
        status({ runtime: 'codex' }),
      ],
    }));
    vi.stubGlobal('window', { pantheon: { query } });
    const h = mount(() => useRuntimeStatus());
    await h.flush();
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenLastCalledWith('runtime.status', {});
    expect(h.value.unavailable).toEqual({ claude: rs('notInstalled') });

    vi.advanceTimersByTime(5 * 60_000);
    await h.flush();
    expect(query).toHaveBeenCalledTimes(2);

    h.value.refresh();
    await h.flush();
    expect(query).toHaveBeenCalledTimes(3);
    expect(query).toHaveBeenLastCalledWith('runtime.status', { refresh: 'true' });

    h.unmount();
    vi.advanceTimersByTime(10 * 60_000);
    expect(query).toHaveBeenCalledTimes(3);
  });
});
