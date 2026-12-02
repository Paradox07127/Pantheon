import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BoardSnapshot, BridgeResult, EventFrame } from '@pantheon/protocol';
import { startSync, type DaemonEvent, type SyncView } from '@/data/sync';

const SNAPSHOT_KEY = 'pantheon.boardSnapshot.v1';
let stored: Map<string, string>;
beforeEach(() => {
  vi.useFakeTimers();
  stored = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const board = (cursor: number): BoardSnapshot => ({
  cursor,
  projects: [],
  sessions: [],
  session_turns: [],
  workspaces: [],
});
const event = (sequence: number, event_id = `e${sequence}`): DaemonEvent => ({
  sequence,
  event_id,
  kind: 'session.renamed',
  aggregate_id: 'a',
  aggregate_revision: 1,
  project_id: 'p',
  causation_id: '',
  created_at: 0,
  payload: null,
});

// Lets the promise callbacks of answered queries run.
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function setup(options: { project_id?: string } = {}) {
  const queries: {
    method: string;
    params: Record<string, string> | undefined;
    answer: (result: BridgeResult<unknown>) => Promise<void>;
    reject: (error: Error) => Promise<void>;
  }[] = [];
  const subs: {
    options: { cursor?: number; project_id?: string };
    push: (frame: EventFrame) => void;
    ended: boolean;
  }[] = [];
  const bridge = {
    query: (method: string, params?: Record<string, string>) =>
      new Promise<BridgeResult<unknown>>((resolve, reject) => {
        queries.push({
          method,
          params,
          answer: async (result) => {
            resolve(result);
            await flush();
          },
          reject: async (error) => {
            reject(error);
            await flush();
          },
        });
      }),
    subscribe: (
      options: { cursor?: number; project_id?: string },
      listener: (frame: EventFrame) => void,
    ) => {
      const sub = { options, push: listener, ended: false };
      subs.push(sub);
      return () => {
        sub.ended = true;
      };
    },
    command: vi.fn(),
  };
  const views: SyncView[] = [];
  const sync = startSync(bridge, options, (view) => views.push(view));
  const view = () => views.at(-1)!;
  const sequences = () => view().events.map((e) => e.sequence);
  // Answers the startup query with the given cursor and acknowledges the subscription.
  const live = async (cursor: number) => {
    await queries.at(-1)!.answer({ ok: true, value: board(cursor) });
    subs.at(-1)!.push({ type: 'subscribed', cursor });
  };
  return { bridge, queries, subs, views, view, sequences, sync, live };
}

it('starts connecting, reads the board, then subscribes from its cursor and goes live', async () => {
  const t = setup({ project_id: 'p1' });
  expect(t.view().status).toEqual({ state: 'connecting' });
  expect(t.queries.map((q) => [q.method, q.params])).toEqual([['board', { project_id: 'p1' }]]);
  expect(t.subs).toHaveLength(0);
  await t.queries[0]!.answer({ ok: true, value: board(5) });
  expect(t.view().board?.cursor).toBe(5);
  expect(t.view().cursor).toBe(5);
  expect(t.subs.map((s) => s.options)).toEqual([{ cursor: 5, project_id: 'p1' }]);
  t.subs[0]!.push({ type: 'subscribed', cursor: 5 });
  await flush();
  expect(t.view().status).toEqual({ state: 'live' });
});
it('goes offline when the board read fails and retries the whole startup after a backoff', async () => {
  const t = setup();
  await t.queries[0]!.answer({ ok: false, error: { code: 'unavailable', message: 'no daemon' } });
  expect(t.view().status).toEqual({ state: 'offline', reason: 'no daemon' });
  await vi.advanceTimersByTimeAsync(499);
  expect(t.queries).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(t.queries).toHaveLength(2);
  expect(t.view().status).toEqual({ state: 'connecting' });
  await t.queries[1]!.answer({ ok: false, error: { code: 'unavailable', message: 'no daemon' } });
  await vi.advanceTimersByTimeAsync(999);
  expect(t.queries).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(t.queries).toHaveLength(3);
  await t.live(0);
  expect(t.subs).toHaveLength(1);
});
it('shows the board an earlier window stored at once, marked stale, until its own read lands', async () => {
  const first = setup();
  await first.live(7);
  expect(stored.has(SNAPSHOT_KEY)).toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  first.sync.stop();

  const second = setup();
  expect(second.view()).toMatchObject({
    board: { cursor: 7 },
    stale: true,
    status: { state: 'connecting' },
  });
  // The stored board's cursor is no place to subscribe from.
  expect(second.subs).toHaveLength(0);
  await second.queries[0]!.answer({ ok: true, value: board(8) });
  expect(second.view()).toMatchObject({ board: { cursor: 8 }, stale: false });
  expect(second.subs.map((s) => s.options.cursor)).toEqual([8]);
});
it('leaves no duplicate entries after reconnecting from the cursor', async () => {
  const t = setup();
  await t.live(0);
  for (const seq of [1, 2, 3]) t.subs[0]!.push({ type: 'event', event: event(seq) });
  t.subs[0]!.push({ type: 'closed', code: 1013, reason: 'Replay from last cursor' });
  await flush();
  expect(t.view().status).toEqual({ state: 'offline', reason: '1013 Replay from last cursor' });
  expect(t.subs).toHaveLength(2);
  expect(t.subs[1]!.options.cursor).toBe(3);
  t.subs[1]!.push({ type: 'subscribed', cursor: 3 });
  for (const seq of [2, 3, 4]) t.subs[1]!.push({ type: 'event', event: event(seq) });
  await flush();
  expect(t.sequences()).toEqual([1, 2, 3, 4]);
  expect(t.view().events.map((e) => e.event_id)).toEqual(['e1', 'e2', 'e3', 'e4']);
  expect(t.view().cursor).toBe(4);
});
it('rereads the board on snapshot_required and resubscribes once from its cursor', async () => {
  const t = setup();
  await t.live(10);
  t.subs[0]!.push({ type: 'event', event: event(11) });
  t.subs[0]!.push({ type: 'event', event: event(12) });
  t.subs[0]!.push({ type: 'snapshot_required', cursor: 3 });
  expect(t.view().events).toEqual([]);
  expect(t.queries).toHaveLength(2);
  await t.queries[1]!.answer({ ok: true, value: board(3) });
  expect(t.view().board?.cursor).toBe(3);
  expect(t.view().cursor).toBe(3);
  expect(t.subs).toHaveLength(2);
  expect(t.subs[1]!.options.cursor).toBe(3);
  t.subs[0]!.push({ type: 'closed', code: 1000, reason: '' });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(t.subs).toHaveLength(2);
  // An event replayed from before the reset is new again.
  t.subs[1]!.push({ type: 'event', event: event(11) });
  await flush();
  expect(t.sequences()).toEqual([11]);
});
