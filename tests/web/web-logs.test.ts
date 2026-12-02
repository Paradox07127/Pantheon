import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BridgeResult } from '@pantheon/protocol';
import { HookHost } from './web-hook-host.js';
const mock = vi.hoisted(() => ({
  board: { events: [] as unknown[], status: { state: 'live' }, resync: 0 },
}));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
    subscribe: () => () => {},
  }),
}));
import type { DaemonEvent } from '@/data/sync';
import { readEventHistory, useEventHistory } from '@/data/logs';

const event = (sequence: number, kind: string, payload: unknown = {}): DaemonEvent => ({
  sequence,
  event_id: `event-${sequence}`,
  kind,
  aggregate_id: `aggregate-${sequence}`,
  aggregate_revision: 1,
  project_id: 'project-a',
  causation_id: 'cause',
  created_at: 1_000 + sequence,
  payload,
});

describe('history read', () => {
  const pages = (all: DaemonEvent[], cursor: number, limit: number) => {
    const calls: Record<string, string>[] = [];
    const query = async (
      _method: string,
      params?: Record<string, string>,
    ): Promise<BridgeResult<unknown>> => {
      calls.push(params ?? {});
      const after = Number(params?.after ?? 0);
      const events = all.filter((e) => e.sequence > after).slice(0, limit);
      return { ok: true, value: { events, cursor } };
    };
    return { calls, bridge: { query } };
  };

  it('reads page by page up to the cursor of the first page', async () => {
    const all = Array.from({ length: 7 }, (_, i) => event(i + 1, 'turn.running'));
    const { calls, bridge } = pages(all, 5, 2);
    const result = await readEventHistory(bridge, { project_id: 'project-a', after: 0 });
    expect(result).toEqual({ ok: true, value: { events: all.slice(0, 5), cursor: 5 } });
    expect(calls.map((c) => c.after)).toEqual(['0', '2', '4']);
    expect(calls.every((c) => c.project_id === 'project-a')).toBe(true);
  });

  describe('after missed events', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      mock.board = { events: [], status: { state: 'live' }, resync: 0 };
    });

    it('reads the history again from the start and replaces what it had', async () => {
      let all = [1, 2, 3].map((n) => event(n, 'turn.running'));
      const afters: string[] = [];
      vi.stubGlobal('window', {
        pantheon: {
          query: async (_method: string, params?: Record<string, string>) => {
            afters.push(params?.after ?? '');
            const after = Number(params?.after ?? 0);
            return {
              ok: true,
              value: { events: all.filter((e) => e.sequence > after), cursor: all.length },
            };
          },
        },
      });
      const h = new HookHost(() => useEventHistory({ key: 'logs', project_id: null, after: 0 }));
      h.render();
      await h.flush();
      expect(h.value.events?.map((e) => e.event_id)).toEqual(['event-1', 'event-2', 'event-3']);
      // The daemon restarted: its sequence starts over with other events.
      all = [{ ...event(1, 'turn.failed'), event_id: 'restarted-1' }];
      mock.board = { ...mock.board, resync: 1 };
      h.render();
      await h.flush();
      h.unmount();
      expect(afters).toEqual(['0', '0']);
      expect(h.value.events?.map((e) => e.event_id)).toEqual(['restarted-1']);
    });
  });
});

describe('history hook', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    mock.board = { events: [], status: { state: 'live' }, resync: 0 };
  });

  const sequences = (events: DaemonEvent[] | null | undefined) => events?.map((e) => e.sequence);
  it('keeps the live events newer than a history the daemon replaced during the read', async () => {
    let replaced = false;
    vi.stubGlobal('window', {
      pantheon: {
        query: async () => {
          if (replaced)
            return { ok: true, value: { events: [event(1, 'turn.running')], cursor: 1 } };
          replaced = true;
          return { ok: true, value: { events: [], cursor: 0, snapshot_required: true } };
        },
      },
    });
    mock.board = { ...mock.board, events: [event(2, 'turn.failed')] };
    const h = new HookHost(() => useEventHistory({ key: 'logs', project_id: null, after: 0 }));
    h.render();
    await h.flush();
    h.unmount();
    expect(sequences(h.value.events)).toEqual([1, 2]);
  });
});
