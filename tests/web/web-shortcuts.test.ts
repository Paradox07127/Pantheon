import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({
  board: {} as any,
  shell: {} as any,
  projects: {} as any,
}));
const store = vi.hoisted(
  () => (state: () => any) =>
    Object.assign((selector?: any) => (selector ? selector(state()) : state()), {
      getState: state,
    }),
);
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({ useShell: store(() => mock.shell) }));
const runCommand = vi.hoisted(() => vi.fn(async () => ({ ok: true, value: null })));
vi.mock('@/data/commands', () => ({ runCommand }));
vi.mock('@/screens/projects/view', () => ({ useProjectsView: store(() => mock.projects) }));
import { Sidebar } from '@/components/Sidebar';
import { setShortcutOverrides, SHORTCUTS, useShortcut } from '@/lib/shortcuts';

type Listener = (e: KeyboardEvent) => void;

let listeners: Listener[] = [];

beforeEach(() => {
  mock.board = { board: null, events: [], status: { state: 'live' } };
  mock.projects = {
    query: '',
    opening: false,
    setQuery: vi.fn(),
    setOpening: vi.fn((opening: boolean) => (mock.projects.opening = opening)),
  };
  listeners = [];
  vi.stubGlobal('window', {
    addEventListener: (type: string, fn: Listener) => type === 'keydown' && listeners.push(fn),
    removeEventListener: (type: string, fn: Listener) => {
      if (type === 'keydown') listeners = listeners.filter((l) => l !== fn);
    },
    matchMedia: () => ({ matches: true }),
  });
  vi.stubGlobal('navigator', { userAgent: 'Macintosh' });
});
afterEach(() => {
  unmountAll();
  setShortcutOverrides({});
  vi.unstubAllGlobals();
});

const press = (key: string, mods: Partial<KeyboardEvent> = {}) => {
  const e = {
    key,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    preventDefault: vi.fn(),
    ...mods,
  } as unknown as KeyboardEvent;
  for (const listener of [...listeners]) listener(e);
  return e.preventDefault as ReturnType<typeof vi.fn>;
};

function mountShell(currentProjectId: string | null, screen: 'board') {
  mock.shell = {
    screen,
    sessionId: null,
    theme: 'system',
    sessionGroup: null,
    setScreen: vi.fn((next: string) => (mock.shell.screen = next)),
    startNewSession: vi.fn(),
  };
  mount(() =>
    Sidebar({
      layout: {
        collapsed: false,
        width: 264,
        resize: () => {},
        commit: () => {},
        reset: () => {},
        toggle: () => {},
      },
      projects: [{ id: 'alpha', name: 'Alpha app', roots: [] }],
      currentProjectId,
      onChooseProject: () => {},
      list: { data: [] } as any,
      allNeeds: { items: [] } as any,
    }),
  );
}

describe('new item shortcut', () => {
  it('opens the new-session composer on another screen with a current project', () => {
    mountShell('alpha', 'board');
    expect(press('n', { metaKey: true })).toHaveBeenCalledTimes(1);
    expect(mock.shell.startNewSession).toHaveBeenCalledTimes(1);
    expect(mock.projects.opening).toBe(false);
  });
});

describe('interrupt shortcut', () => {
  const listed = (state: string, extra: object = {}) => ({
    id: 's1',
    created_at: '2026-01-01T00:00:00.000Z',
    title: 'first',
    runtime: 'claude',
    model: null,
    effort: null,
    permission_mode: 'ask',
    workspace_id: 'workspace-s1',
    workspace_kind: 'linked_worktree',
    state,
    waiting: 0,
    reconciling: false,
    stopping: false,
    last_activity_at: '2026-01-01T00:00:00.000Z',
    changes: null,
    merge: null,
    ...extra,
  });
  const mountSidebar = (session: object) => {
    mock.board = {
      board: { sessions: [{ id: 's1', revision: 7 }] },
      events: [],
      status: { state: 'live' },
    };
    mock.shell = { screen: 'sessions', sessionId: 's1', sessionGroup: null };
    mount(() =>
      Sidebar({
        layout: {
          collapsed: false,
          width: 264,
          resize: () => {},
          commit: () => {},
          reset: () => {},
          toggle: () => {},
        },
        projects: [{ id: 'alpha', name: 'Alpha app', roots: [] }],
        currentProjectId: 'alpha',
        onChooseProject: () => {},
        list: { data: [session] } as any,
        allNeeds: { items: [] } as any,
      }),
    );
  };

  it('interrupts the turn of the shown session on ⌘.', () => {
    runCommand.mockClear();
    mountSidebar(listed('running'));
    expect(press('.', { metaKey: true })).toHaveBeenCalledTimes(1);
    expect(runCommand).toHaveBeenCalledWith('session.interrupt', { session_id: 's1' }, 7);
  });
});

describe('shortcut registry', () => {
  it('gives no two app-wide default keys to the same press', () => {
    const keys = SHORTCUTS.filter((s) => s.scope === 'app' && s.keys !== '').map((s) => s.keys);
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
  });

  it('runs a shortcut on its keys only, and not while disabled', () => {
    const run = vi.fn();
    const h = mount(() => useShortcut('sidebar', run));
    press('b', { metaKey: true, shiftKey: true });
    press('k', { metaKey: true });
    press('b');
    expect(run).not.toHaveBeenCalled();
    expect(press('b', { metaKey: true })).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    h.unmount();
    mount(() => useShortcut('sidebar', run, false));
    press('b', { metaKey: true });
    expect(run).toHaveBeenCalledTimes(1);
  });
});
