import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Session } from '@pantheon/domain';
import { unmountAll } from './web-hook-host.js';

// The window and its storage exist before the modules load, as in the app, so the modules'
// storage listeners are in place.
const mock = vi.hoisted(() => {
  const state = {
    board: {} as any,
    command: (async () => ({ ok: true, value: {} })) as (...args: any[]) => Promise<unknown>,
    items: new Map<string, string>(),
    listeners: new Set<(event: any) => void>(),
  };
  Object.assign(globalThis, {
    window: {
      pantheon: {
        command: (...args: any[]) => state.command(...args),
        setMenuShortcuts: async () => ({ ok: true, value: null }),
      },
      addEventListener: (type: string, listener: (event: any) => void) => {
        if (type === 'storage') state.listeners.add(listener);
      },
      removeEventListener: (_type: string, listener: (event: any) => void) =>
        void state.listeners.delete(listener),
    },
    localStorage: {
      get length() {
        return state.items.size;
      },
      key: (i: number) => [...state.items.keys()][i] ?? null,
      getItem: (key: string) => state.items.get(key) ?? null,
      setItem: (key: string, value: string) => void state.items.set(key, value),
      removeItem: (key: string) => void state.items.delete(key),
    },
  });
  return state;
});
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
import { draftKey, useDrafts } from '@/data/drafts';
import { useQueued } from '@/screens/sessions/compose';

const idle: Session = {
  id: 'session-a',
  revision: 2,
  project_id: 'project-a',
  runtime: 'claude',
  state: 'open',
  turn_count: 1,
};
const message = (text: string) => ({ text, attachments: [], skills: [] });
const skill = { name: 'review', path: '/skills/review' };
const attachment = { id: 'attachment-a', name: 'notes.txt', mime: 'text/plain' };
const KEY = draftKey('project-a', 'session-a');

/** A new window opens: its modules load afresh and read what storage holds. */
async function openWindow() {
  vi.resetModules();
  return {
    drafts: await import('@/data/drafts'),
    compose: await import('@/screens/sessions/compose'),
  };
}

/** Another window stores the value: the storage changes and this window hears of it. */

let command: ReturnType<typeof vi.fn<(...args: any[]) => Promise<unknown>>>;
beforeEach(() => {
  mock.items.clear();
  useDrafts.setState({ drafts: {}, answers: {} });
  useQueued.setState({ queued: {}, failures: {} });
  command = vi.fn(async () => ({ ok: true, value: {} }));
  mock.command = command;
  mock.board = {
    board: { cursor: 1, projects: [], sessions: [idle] },
    events: [],
    resync: 0,
    refresh() {},
  };
});
afterEach(() => {
  unmountAll();
});

it('keeps a draft in storage and reads it back in a new window', async () => {
  useDrafts.getState().update(KEY, () => ({ text: 'half a thought' }));
  useDrafts.getState().update(KEY, () => ({ attachments: [attachment], skills: [skill] }));
  useDrafts.getState().update(KEY, () => ({ uploading: 1 }));

  const { drafts } = await openWindow();
  expect(drafts.useDrafts).not.toBe(useDrafts);
  expect(drafts.useDrafts.getState().drafts[KEY]).toEqual({
    text: 'half a thought',
    attachments: [attachment],
    skills: [skill],
    refs: [],
    github: [],
    uploading: 0,
  });
});

it('keeps queued messages in storage and reads them back in a new window', async () => {
  useQueued.getState().add('session-a', message('one'));
  useQueued.getState().add('session-a', message('two'));
  useQueued.getState().remove('session-a', 0);
  const { compose } = await openWindow();
  expect(compose.useQueued.getState().queued['session-a']).toEqual([message('two')]);
});
