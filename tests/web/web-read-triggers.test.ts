import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BoardSnapshot, BridgeResult, EventFrame } from '@pantheon/protocol';
import { deferred, mount, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({
  board: {} as any,
}));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
import { useProjectQuery } from '@/data/project-read';
import { startSync, type DaemonEvent } from '@/data/sync';

const board = (cursor: number): BoardSnapshot => ({
  cursor,
  projects: [],
  sessions: [],
  session_turns: [],
  workspaces: [],
});
const event = (sequence: number, kind: string, project_id = 'project-a'): DaemonEvent => ({
  sequence,
  event_id: `event-${sequence}`,
  kind,
  aggregate_id: 'session-a',
  aggregate_revision: 1,
  project_id,
  causation_id: '',
  created_at: 0,
  payload: null,
});
const isFacts = (value: unknown) => value !== undefined;

let stored: Map<string, string>;
let reads: { method: string; answer: (result: BridgeResult<unknown>) => void }[];
beforeEach(() => {
  vi.useFakeTimers();
  stored = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  });
  reads = [];
  vi.stubGlobal('window', {
    pantheon: {
      query: vi.fn((method: string) => {
        const answer = deferred<BridgeResult<unknown>>();
        reads.push({ method, answer: answer.resolve });
        return answer.promise;
      }),
    },
    addEventListener() {},
    removeEventListener() {},
  });
  mock.board = {
    board: board(1),
    events: [],
    cursor: 1,
    changed: 1,
    status: { state: 'live' },
    resync: 0,
    trace_revision: 0,
  };
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// A board sync whose board reads answer with the cursor `at` holds, and whose views feed the board hook.
function liveSync(at: { cursor: number }) {
  let push!: (frame: EventFrame) => void;
  const sync = startSync(
    {
      query: async () => ({ ok: true, value: board(at.cursor) }),
      subscribe: (_options, listener) => {
        push = listener;
        return () => {};
      },
    },
    {},
    (view) => {
      mock.board = view;
    },
  );
  return { sync, push: (frame: EventFrame) => push(frame) };
}

it('refreshes a stored-state query on a board change or stream reconnect', async () => {
  const at = { cursor: 5 };
  const { sync, push } = liveSync(at);
  await vi.advanceTimersByTimeAsync(0);
  push({ type: 'subscribed', cursor: 5 });
  await vi.advanceTimersByTimeAsync(0);
  const h = mount(() =>
    useProjectQuery('workflow.policy', 'project-stream', isFacts, undefined, { events: true }),
  );
  await h.flush();
  expect(reads.map((r) => r.method)).toEqual(['workflow.policy']);
  reads[0]!.answer({ ok: true, value: {} });
  await h.flush();

  at.cursor = 6;
  push({ type: 'event', event: event(6, 'agent.message.delta', 'project-stream') });
  await vi.advanceTimersByTimeAsync(2_500);
  expect(mock.board.board.cursor).toBe(6);
  h.render();
  await h.flush();
  expect(reads.map((r) => r.method)).toEqual(['workflow.policy']);

  at.cursor = 7;
  push({ type: 'event', event: event(7, 'session.renamed', 'project-stream') });
  await vi.advanceTimersByTimeAsync(200);
  expect(mock.board.board.cursor).toBe(7);
  h.render();
  await h.flush();
  expect(reads.map((r) => r.method)).toEqual(['workflow.policy', 'workflow.policy']);
  reads[1]!.answer({ ok: true, value: {} });
  await h.flush();

  push({ type: 'closed', code: 1006, reason: 'connection lost' });
  await vi.advanceTimersByTimeAsync(500);
  h.render();
  await h.flush();
  expect(reads).toHaveLength(2);

  push({ type: 'subscribed', cursor: 7 });
  await vi.advanceTimersByTimeAsync(0);
  h.render();
  await h.flush();
  expect(reads).toHaveLength(3);
  expect(reads[2]!.method).toBe('workflow.policy');
  sync.stop();
});

it('shows no answer of the previous input while a read of the new one is out or failed', async () => {
  let path = 'a';
  const h = mount(() => useProjectQuery('repo.blame', 'project-inputs', isFacts, { path }));
  await h.flush();
  reads[0]!.answer({ ok: true, value: { path: 'a' } });
  await h.flush();
  expect(h.value.read).toEqual({ path: 'a' });

  path = 'b';
  h.render();
  await h.flush();
  expect(reads).toHaveLength(2);
  expect(h.value.read).toBeNull();
  expect(h.value.loading).toBe(true);
  reads[1]!.answer({ ok: false, error: { code: 'git_failed', message: 'no such path' } });
  await h.flush();
  expect(h.value.read).toBeNull();
  expect(h.value.error).not.toBeNull();
});
