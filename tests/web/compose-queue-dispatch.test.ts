import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Session } from '@pantheon/domain';
import { mount, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({ board: {} as any, toasts: [] as any[] }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/components/Toast', async (actual) => ({
  ...(await actual<object>()),
  toast: (options: unknown) => {
    mock.toasts.push(options);
    return 'toast';
  },
}));
import { useDrafts } from '@/data/drafts';
import { useQueueDispatch, useQueued } from '@/screens/sessions/parts';

const idle: Session = {
  id: 'session-a',
  revision: 2,
  project_id: 'project-a',
  runtime: 'claude',
  state: 'open',
  turn_count: 1,
};
const compactable = [
  {
    runtime: 'claude',
    enabled: true,
    installed: true,
    auth: { state: 'logged_in' },
    capabilities: {
      manual_compaction: { status: 'supported' },
      compaction_instructions: { status: 'supported' },
    },
  },
];

let session: Session;
let command: ReturnType<typeof vi.fn>;
let stored: Map<string, string>;
let storable: boolean;
const mountDispatch = () => mount(() => useQueueDispatch());
const entry = (text: string) => ({ text, attachments: [], skills: [] });
const sent = () => command.mock.calls.map(([c]) => [c.type, c.input.input]);

beforeEach(() => {
  session = idle;
  mock.toasts = [];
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
    pantheon: {
      command,
      query: vi.fn(async (method: string) =>
        method === 'runtime.status' ? { ok: true, value: compactable } : { ok: true, value: [] },
      ),
    },
    addEventListener() {},
    removeEventListener() {},
  });
  stored = new Map();
  storable = true;
  vi.stubGlobal('localStorage', {
    get length() {
      return stored.size;
    },
    key: (i: number) => [...stored.keys()][i] ?? null,
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (!storable) throw new Error('QuotaExceededError');
      stored.set(k, v);
    },
    removeItem: (k: string) => {
      if (!storable) throw new Error('QuotaExceededError');
      stored.delete(k);
    },
  });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

it('tries a failed queued message again once the board is live again', async () => {
  command.mockResolvedValueOnce({
    ok: false,
    error: { code: 'daemon_unavailable', message: 'gone' },
  });
  mock.board.status = { state: 'live' };
  const h = mountDispatch();
  useQueued.getState().add('session-a', entry('one'));
  h.render();
  await h.flush();
  h.render();
  await h.flush();
  expect(sent()).toEqual([['session.send', 'one']]);

  mock.board.status = { state: 'offline', reason: 'closed' };
  h.render();
  await h.flush();
  mock.board.status = { state: 'live' };
  h.render();
  await h.flush();
  expect(sent()).toEqual([
    ['session.send', 'one'],
    ['session.send', 'one'],
  ]);
  expect(useQueued.getState().queued['session-a']).toEqual([]);
});
