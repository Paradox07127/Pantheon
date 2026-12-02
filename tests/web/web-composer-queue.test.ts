import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Session } from '@pantheon/domain';
import type { WorkbenchSession } from '@pantheon/protocol';
import { find, type HookHost, mount, nodes, text, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({ board: {} as any }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
import { useDrafts } from '@/data/drafts';
import { useQueueDispatch, useQueued } from '@/screens/sessions/parts';
import { QueueDock } from '@/screens/sessions/QueueDock';
import { SessionCompose } from '@/screens/sessions/SessionsScreen';

const listed: WorkbenchSession = {
  id: 'session-a',
  created_at: '2026-01-01T00:00:00.000Z',
  title: 'title of session-a',
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: 'workspace-a',
  workspace_kind: 'linked_worktree',
  state: 'running',
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-01-01T00:00:00.000Z',
  changes: null,
  merge: null,
};
const running: Session = {
  id: 'session-a',
  revision: 2,
  project_id: 'project-a',
  runtime: 'claude',
  state: 'running',
  turn_count: 1,
};

let session: Session;
let command: ReturnType<typeof vi.fn>;
// The app's queue dispatcher renders along, as App mounts it beside the composer.
const compose = () =>
  mount(() => {
    useQueueDispatch();
    return SessionCompose({ session, listed, title: 'title of session-a' });
  });
const mountDispatch = () => mount(() => useQueueDispatch());
const box = (h: HookHost<any>) => find(h.value, (n) => n.type === 'textarea');
const key = (extra: object) => ({
  key: 'Enter',
  shiftKey: false,
  altKey: false,
  nativeEvent: { isComposing: false },
  preventDefault() {},
  ...extra,
});
function queue(h: HookHost<any>, input: string) {
  box(h).props.onChange({ target: { value: input } });
  h.render();
  box(h).props.onKeyDown(key({}));
  h.render();
}
const entry = (text: string) => ({ text, attachments: [], skills: [] });
const dockAlerts = () =>
  nodes(mount(() => QueueDock({ session })).value).filter((n) => n.props.role === 'alert');
const sent = () => command.mock.calls.map(([c]) => [c.type, c.input.input]);

beforeEach(() => {
  session = running;
  useDrafts.setState({ drafts: {}, answers: {} });
  useQueued.setState({ queued: {}, failures: {} });
  mock.board = {
    status: { state: 'live' },
    board: {
      cursor: 1,
      projects: [],
      get sessions() {
        return [session];
      },
    },
    events: [],
    resync: 0,
    refresh() {},
  };
  command = vi.fn(async () => ({ ok: true, value: {} }));
  vi.stubGlobal('window', {
    pantheon: { command, query: vi.fn(async () => ({ ok: true, value: [] })) },
    addEventListener() {},
    removeEventListener() {},
  });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

it('queues the input on Enter while a turn runs and clears the box', async () => {
  const h = compose();
  queue(h, 'first line\nsecond line');
  expect(useQueued.getState().queued['session-a']).toEqual([entry('first line\nsecond line')]);
  expect(box(h).props.value).toBe('');
  expect(text(h.value)).not.toContain('first line');
  await h.flush();
  expect(command).not.toHaveBeenCalled();
});

it('sends only the first queued message once the session is idle', async () => {
  const h = compose();
  queue(h, 'one');
  queue(h, 'two');
  session = { ...running, state: 'open' };
  h.render();
  await h.flush();
  h.render();
  await h.flush();
  expect(sent()).toEqual([['session.send', 'one']]);
  expect(useQueued.getState().queued['session-a']).toEqual([entry('two')]);
});

it('puts the message back in front when its send fails', async () => {
  command.mockResolvedValue({ ok: false, error: { code: 'resource_busy', message: 'busy' } });
  const h = compose();
  queue(h, 'one');
  queue(h, 'two');
  session = { ...running, state: 'open' };
  h.render();
  await h.flush();
  h.render();
  await h.flush();
  expect(sent()).toEqual([['session.send', 'one']]);
  expect(useQueued.getState().queued['session-a']).toEqual([entry('one'), entry('two')]);
  expect(dockAlerts()).toHaveLength(1);
});

it('sends a queued message whose answer was lost again as the same command', async () => {
  command.mockResolvedValueOnce({
    ok: false,
    error: { code: 'command_timeout', message: 'no answer' },
  });
  session = { ...running, state: 'open' };
  const h = mountDispatch();
  useQueued.getState().add('session-a', entry('one'));
  useQueued.getState().add('session-a', entry('two'));
  h.render();
  await h.flush();
  expect(useQueued.getState().queued['session-a']).toEqual([entry('one'), entry('two')]);

  // The lost send committed: its turn ran and the session is idle again.
  session = { ...session, revision: session.revision + 2, turn_count: session.turn_count + 1 };
  h.render();
  await h.flush();
  const [first, again] = command.mock.calls.map(([c]) => c);
  expect(again.idempotency_key).toBe(first.idempotency_key);
  expect(again.expected_revision).toBe(running.revision);
  expect(useQueued.getState().queued['session-a']).toEqual([entry('two')]);
});
