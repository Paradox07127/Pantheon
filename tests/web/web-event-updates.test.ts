import type { SessionTurn } from '@pantheon/domain';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WorkbenchSession } from '@pantheon/protocol';
import { type HookHost, mount, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({
  board: {} as any,
}));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
import { useNeedsYou } from '@/data/needs-you';
import { type DaemonEvent } from '@/data/sync';
import { useSessionDiff, useSessionList, useTurnDiff } from '@/data/workbench-sessions';

const listed = (id: string, extra: Partial<WorkbenchSession> = {}): WorkbenchSession => ({
  id,
  created_at: '2026-01-01T00:00:00.000Z',
  title: `title of ${id}`,
  runtime: 'fixture',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: `workspace-${id}`,
  workspace_kind: 'linked_worktree',
  state: 'idle',
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-01-01T00:00:00.000Z',
  changes: null,
  merge: null,
  ...extra,
});
const event = (
  sequence: number,
  kind: string,
  aggregate_id: string,
  payload: unknown = {},
): DaemonEvent => ({
  sequence,
  event_id: `event-${sequence}`,
  kind,
  aggregate_id,
  aggregate_revision: 1,
  project_id: 'project-a',
  causation_id: '',
  created_at: 1_000 + sequence,
  payload,
});
const turn = (id: string): SessionTurn => ({
  id,
  revision: 1,
  project_id: 'project-a',
  session_id: 'session-a',
  input: `input of ${id}`,
  kind: 'send',
  delivery: 'delivered',
  state: 'running',
});

let reads: string[];
let answers: Record<string, unknown>;
let listeners: Record<string, (() => void)[]>;
// Delivers events through the board store and lets every debounce and read settle.
async function deliver(h: HookHost<any>, ...events: DaemonEvent[]) {
  mock.board = { ...mock.board, events: [...mock.board.events, ...events] };
  h.render();
  await vi.advanceTimersByTimeAsync(2_500);
  await h.flush();
}

beforeEach(() => {
  vi.useFakeTimers();
  reads = [];
  answers = {
    'session.list': [listed('session-a'), listed('session-b')],
  };
  mock.board = {
    board: { sessions: [], session_turns: [] },
    events: [],
    status: { state: 'live' },
    cursor: 0,
    resync: 0,
    trace_revision: 0,
  };
  listeners = {};
  vi.stubGlobal('window', {
    pantheon: {
      query: vi.fn(async (method: string) => {
        reads.push(method);
        return { ok: true, value: answers[method] };
      }),
    },
    addEventListener: (type: string, listener: () => void) =>
      (listeners[type] ??= []).push(listener),
    removeEventListener: (type: string, listener: () => void) =>
      (listeners[type] = (listeners[type] ?? []).filter((l) => l !== listener)),
  });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('shows a worktree edited outside the app once another session has an event', async () => {
  answers['session.list'] = [listed('session-a'), listed('session-b', { state: 'running' })];
  const h = mount(() => useSessionList('project-a'));
  await h.flush();
  answers['session.list'] = [
    listed('session-a', { state: 'ready', changes: { files: 1, additions: 3, deletions: 0 } }),
    listed('session-b', { state: 'running' }),
  ];
  await deliver(h, event(1, 'agent.tool.completed', 'session-b', { session_id: 'session-b' }));
  expect((h.value.data as WorkbenchSession[])[0]).toMatchObject({
    state: 'ready',
    changes: { files: 1, additions: 3, deletions: 0 },
  });
});
it('reads the whole session list again once the sync reports missed events', async () => {
  const h = mount(() => useSessionList('project-a'));
  await h.flush();
  answers['session.list'] = [
    listed('session-a', { state: 'running' }),
    listed('session-b', { state: 'running' }),
  ];
  mock.board = { ...mock.board, resync: 1 };
  h.render();
  await h.flush();
  expect(reads).toEqual(['session.list', 'session.list']);
  expect((h.value.data as WorkbenchSession[]).map((s) => s.state)).toEqual(['running', 'running']);
});
it('reads the session and turn diffs again after one of its turns ends', async () => {
  answers['session.diff'] = { files: [], truncated: false };
  answers['session.turn_diff'] = { files: [], truncated: false };
  mock.board = {
    ...mock.board,
    board: { sessions: [], session_turns: [turn('turn-a')], workspaces: [] },
  };
  const diff = mount(() => useSessionDiff('session-a'));
  const turnDiff = mount(() => useTurnDiff('session-a', 'turn-a'));
  await diff.flush();
  await turnDiff.flush();
  mock.board = { ...mock.board, events: [event(1, 'turn.completed', 'turn-a')] };
  diff.render();
  turnDiff.render();
  await vi.advanceTimersByTimeAsync(2_500);
  await diff.flush();
  await turnDiff.flush();
  expect([...reads].sort()).toEqual([
    'session.diff',
    'session.diff',
    'session.turn_diff',
    'session.turn_diff',
  ]);
});
it("never shows the previous project's needs-you items after switching projects", async () => {
  answers['needs_you.list'] = { items: [{ id: 'item-of-a' }] };
  let project = 'project-a';
  const h = mount(() => useNeedsYou(project));
  await h.flush();
  expect(h.value.items).toEqual([{ id: 'item-of-a' }]);
  project = 'project-b';
  h.render();
  expect(h.value).toMatchObject({ items: null, loading: true });
});
