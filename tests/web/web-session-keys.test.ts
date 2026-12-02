import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NeedsYouItem } from '@pantheon/domain';
import type { WorkbenchSession } from '@pantheon/protocol';
import { type HookHost, find, mount, named, nodes, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({
  board: {} as any,
  shell: {} as any,
  projects: {} as any,
  current: {} as any,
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
vi.mock('@/store', () => ({
  useShell: Object.assign(
    store(() => mock.shell),
    {
      setState: (patch: object) => Object.assign(mock.shell, patch),
    },
  ),
}));
vi.mock('@/screens/projects/view', () => ({ useProjectsView: store(() => mock.projects) }));
vi.mock('@/data/current-project', () => ({
  useCurrentProject: Object.assign(
    store(() => mock.current),
    { subscribe: () => () => {} },
  ),
}));
import { Sidebar } from '@/components/Sidebar';
import { setShortcutOverrides } from '@/lib/shortcuts';
import { SessionListRow } from '@/screens/sessions/SessionsScreen';

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

const session = (
  id: string,
  state: WorkbenchSession['state'],
  minute: number,
  extra: Partial<WorkbenchSession> = {},
): WorkbenchSession => ({
  id,
  created_at: at(0),
  title: `title of ${id}`,
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: `workspace-${id}`,
  workspace_kind: 'linked_worktree',
  state,
  waiting: state === 'waiting' ? 1 : 0,
  waiting_kind: state === 'waiting' ? 'approval' : undefined,
  reconciling: false,
  stopping: false,
  last_activity_at: at(minute),
  changes: null,
  merge: null,
  ...extra,
});

// Needs you, working (newest first), then ended.
const LIST = [
  session('r2', 'running', 2),
  session('w1', 'waiting', 1),
  session('i1', 'idle', 1),
  session('r1', 'running', 5),
  session('d1', 'done', 1),
];
const STOPS = ['group:waiting', 'w1', 'group:working', 'r1', 'r2', 'group:ended', 'i1', 'd1'];

type Listener = (e: KeyboardEvent) => void;
let listeners: { type: string; run: Listener }[];
let commands: { type: string; input: unknown }[];

beforeEach(() => {
  listeners = [];
  commands = [];
  mock.board = {
    board: {
      sessions: LIST.map((s) => ({ id: s.id, revision: 3, project_id: 'project-a' })),
      workspaces: [],
    },
    events: [],
    status: { state: 'live' },
    refresh() {},
  };
  mock.projects = { setOpening: vi.fn() };
  mock.current = { choose: vi.fn() };
  mock.shell = {
    screen: 'board',
    sessionId: null,
    theme: 'system',
    sessionGroup: null,
    setScreen: vi.fn(),
    startNewSession: vi.fn(),
    followFirstSession: vi.fn(),
    renaming: null,
    renameSession: vi.fn((id: string | null) => {
      mock.shell.renaming = id;
    }),
    openSession: vi.fn((id: string) => {
      mock.shell.screen = 'sessions';
      mock.shell.sessionId = id;
    }),
    openProjectSession: vi.fn(),
  };
  vi.stubGlobal('window', {
    addEventListener: (type: string, run: Listener) => listeners.push({ type, run }),
    removeEventListener: (type: string, run: Listener) => {
      listeners = listeners.filter((l) => l.type !== type || l.run !== run);
    },
    matchMedia: () => ({ matches: true }),
    pantheon: {
      command: vi.fn(async (command: any) => {
        commands.push(command);
        return { ok: true, value: {} };
      }),
      query: vi.fn(async () => ({ ok: true, value: null })),
    },
  });
  vi.stubGlobal('document', {
    addEventListener() {},
    removeEventListener() {},
    hasFocus: () => true,
    visibilityState: 'visible',
  });
  // These lists are grouped by state.
  vi.stubGlobal('localStorage', {
    getItem: (key: string) =>
      key.startsWith('pantheon.sessionView.') ? '{"grouping":"state"}' : null,
    setItem() {},
  });
  vi.stubGlobal('navigator', { userAgent: 'Macintosh' });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

const event = (key: string, mods: Record<string, unknown> = {}) =>
  ({
    key,
    code: '',
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    preventDefault: vi.fn(),
    ...mods,
  }) as any;

const press = (key: string, mods: Record<string, unknown> = {}, type = 'keydown') => {
  const e = event(key, mods);
  for (const l of [...listeners]) if (l.type === type) l.run(e);
  return e.preventDefault as ReturnType<typeof vi.fn>;
};

function mountSidebar(
  all: NeedsYouItem[] = [],
  list: WorkbenchSession[] = LIST,
  layout: () => { collapsed: boolean; toggle: () => void } = () => ({
    collapsed: false,
    toggle: () => {},
  }),
  failed: { allNeeds?: string } = {},
) {
  return mount(() =>
    Sidebar({
      layout: { width: 280, resize: () => {}, commit: () => {}, reset: () => {}, ...layout() },
      projects: [
        { id: 'project-a', name: 'Alpha', roots: [] },
        { id: 'project-b', name: 'Beta', roots: [] },
      ],
      currentProjectId: 'project-a',
      onChooseProject: () => {},
      list: { data: list } as any,
      allNeeds: failed.allNeeds
        ? ({ items: null, error: failed.allNeeds } as any)
        : ({ items: all, error: null } as any),
    }),
  );
}

/** Fake list stops, one per key, recording focus. */
const stops = (keys: readonly string[]) =>
  keys.map((key) => ({
    dataset: key.startsWith('group:') ? { stop: key } : { session: key },
    focus: vi.fn(),
  }));

function listKey(h: HookHost<any>, from: string, key: string, mods = {}) {
  const els = stops(STOPS);
  const nav = find(h.value, (n) => n.type === 'nav');
  const e = event(key, {
    ...mods,
    target: { dataset: from.startsWith('group:') ? { stop: from } : { session: from } },
    currentTarget: { querySelectorAll: () => els },
  });
  nav.props.onKeyDown(e);
  h.render();
  const focused = els.find((el) => el.focus.mock.calls.length > 0);
  return {
    focused: focused ? (focused.dataset.session ?? focused.dataset.stop) : null,
    handled: e.preventDefault.mock.calls.length > 0,
  };
}

describe('session list keys', () => {
  // These entries have no default keys; the user records them.
  beforeEach(() =>
    setShortcutOverrides({
      'session-pin': 'Meta+Alt+P',
      'session-unread': 'Meta+Shift+U',
      'session-rename': 'Meta+Alt+R',
      'next-attention': 'Meta+Alt+A',
    }),
  );
  afterEach(() => setShortcutOverrides({}));

  it('moves between group headers and rows with the arrows, Home and End', () => {
    const h = mountSidebar();
    expect(listKey(h, 'group:waiting', 'ArrowDown').focused).toBe('w1');
    expect(listKey(h, 'w1', 'ArrowDown').focused).toBe('group:working');
    expect(listKey(h, 'w1', 'ArrowUp').focused).toBe('group:waiting');
    expect(listKey(h, 'r2', 'Home').focused).toBe('group:waiting');
    expect(listKey(h, 'r2', 'End').focused).toBe('group:ended');
    expect(listKey(h, 'group:ended', 'ArrowDown')).toEqual({ focused: null, handled: true });
  });

  it('keeps one tab stop, on the row last moved to', () => {
    const h = mountSidebar();
    const tabStops = () =>
      nodes(h.value)
        .filter((n) => n.props.tabIndex === 0)
        .map((n) => n.props.session?.id ?? n.props['data-stop']);
    expect(tabStops()).toEqual(['group:waiting']);
    listKey(h, 'w1', 'ArrowDown');
    expect(tabStops()).toEqual(['group:working']);
  });

  it('opens the focused row with Enter', () => {
    const h = mountSidebar();
    expect(listKey(h, 'r2', 'Enter').handled).toBe(true);
    expect(mock.shell.openSession).toHaveBeenCalledWith('r2');
  });

  it('opens the third visible session with ⌘3', () => {
    mountSidebar();
    expect(press('3', { metaKey: true, code: 'Digit3' })).toHaveBeenCalled();
    expect(mock.shell.openSession).toHaveBeenCalledWith('r2');
  });

  it('pins the focused row with ⌘⌥P and marks it unread with ⌘⇧U', async () => {
    const h = mountSidebar();
    const nav = find(h.value, (n) => n.type === 'nav');
    nav.props.onFocus({ target: { matches: () => true, dataset: { session: 'r1' } } });
    h.render();
    press('π', { metaKey: true, altKey: true, code: 'KeyP' });
    await Promise.resolve();
    expect(commands).toMatchObject([
      { type: 'session.pin', input: { session_id: 'r1', pinned: true } },
    ]);
    expect(press('U', { metaKey: true, shiftKey: true })).toHaveBeenCalled();
    h.render();
    const row = find(h.value, (n) => n.type === SessionListRow && n.props.session.id === 'r1');
    expect(row.props.unread).toBe(true);
  });
});

describe('session row keys', () => {
  const mountRow = (listed: WorkbenchSession) =>
    mount(() => SessionListRow({ session: listed, on: false, now: 0, onSelect() {} }));
  const rowKey = (h: HookHost<any>, key: string, mods = {}) => {
    const e = event(key, mods);
    named(h.value, 'SessionRowButton').props.onKeyDown(e);
    h.render();
    return e.preventDefault.mock.calls.length > 0;
  };

  it('asks to delete the focused row with ⌘⌫, unless delete is off', () => {
    const h = mountRow(session('d1', 'done', 1));
    expect(rowKey(h, 'Backspace', { metaKey: true })).toBe(true);
    expect(named(h.value, 'DeleteDialog').props.open).toBe(true);
    const merged = mountRow(session('m1', 'merged', 1));
    rowKey(merged, 'Backspace', { metaKey: true });
    expect(named(merged.value, 'DeleteDialog').props.open).toBe(false);
  });
});
