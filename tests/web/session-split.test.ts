import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkbenchSession } from '@pantheon/protocol';
import { find, HookHost, named, nodes, text, mount, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({ board: {} as any }));
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/data/logs', async (actual) => ({
  ...(await actual<object>()),
  useEventHistory: () => ({ events: [], error: null, reload() {} }),
}));
import { useCurrentProject } from '@/data/current-project';
import { useShell } from '@/store';
import { zh } from './i18n-setup.js';

const shell = () => useShell.getState();

const listed = (id: string, extra: Partial<WorkbenchSession> = {}): WorkbenchSession => ({
  id,
  created_at: '2026-11-03T08:00:00.000Z',
  title: `title of ${id}`,
  runtime: 'codex',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: `workspace-${id}`,
  workspace_kind: 'linked_worktree',
  state: 'idle',
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-11-03T08:00:00.000Z',
  changes: null,
  merge: null,
  ...extra,
});

let stored: Map<string, string>;
beforeEach(() => {
  stored = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  });
  vi.stubGlobal('navigator', { userAgent: 'Macintosh' });
  useCurrentProject.setState({ projectId: 'project-a' });
  useShell.setState({
    screen: 'sessions',
    sessionId: 'session-a',
    followed: null,
    splitId: null,
    splitPane: 'left',
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('the second session in the store', () => {
  it('opens beside the shown session as the current pane, and closes again', () => {
    shell().openSplit('session-b');
    expect(shell()).toMatchObject({
      sessionId: 'session-a',
      splitId: 'session-b',
      splitPane: 'right',
    });
    shell().focusPane('left');
    expect(shell().splitPane).toBe('left');
    shell().closeSplit('right');
    expect(shell()).toMatchObject({ sessionId: 'session-a', splitId: null, splitPane: 'left' });
  });
});

type Listener = (e: KeyboardEvent) => void;
let keys: Listener[] = [];
let command: ReturnType<typeof vi.fn>;
const session = (id: string, extra: object = {}) => ({
  id,
  revision: 3,
  project_id: 'project-a',
  runtime: 'codex',
  state: 'open',
  turn_count: 0,
  workspace_id: `workspace-${id}`,
  ...extra,
});
const list = (data: WorkbenchSession[]) => ({ data, loading: false, error: null, reload() {} });
const needs = { items: [], loading: false, error: null, reload() {} } as any;
const three = list([listed('session-a'), listed('session-b'), listed('session-c')]);

function stubWindow(innerWidth = 1600) {
  keys = [];
  command = vi.fn(async () => ({ ok: true, value: null }));
  vi.stubGlobal('window', {
    innerWidth,
    innerHeight: 900,
    pantheon: { command, query: vi.fn(async () => ({ ok: true, value: [] })) },
    addEventListener: (type: string, fn: Listener) => type === 'keydown' && keys.push(fn),
    removeEventListener: (type: string, fn: Listener) => {
      if (type === 'keydown') keys = keys.filter((k) => k !== fn);
    },
    matchMedia: () => ({ matches: false }),
  });
  vi.stubGlobal('document', { activeElement: null });
}

const { SessionsScreen } = await import('@/screens/sessions/SessionsScreen');
const { Thread } = await import('@/screens/sessions/Thread');
const { useThreadFind } = await import('@/screens/sessions/ThreadFind');
const { useDrafts } = await import('@/data/drafts');

const screen = (data = three) =>
  mount(() => SessionsScreen({ projectId: 'project-a', needs, list: data }));
const panes = (h: HookHost<any>) => nodes(h.value).filter((n) => n.type === 'section');
const threads = (h: HookHost<any>) => nodes(h.value).filter((n) => n.type === Thread);
const draw = (el: any) => mount(() => el.type(el.props));

describe('two sessions side by side', () => {
  beforeEach(() => {
    stubWindow();
    useDrafts.setState({ drafts: {}, answers: {} });
    mock.board = {
      board: {
        cursor: 1,
        projects: [],
        workspaces: [],
        sessions: [session('session-a'), session('session-b')],
        session_turns: [],
      },
      events: [],
      resync: 0,
      status: { state: 'live' },
      refresh() {},
    };
    shell().openSplit('session-b');
  });
  afterEach(() => {
    unmountAll();
    useThreadFind.getState().close();
  });

  it('shows each session in a pane of its own with its head and no inspector or card', () => {
    const h = screen();
    expect(panes(h).map((p) => p.props['aria-label'])).toEqual([
      'title of session-a',
      'title of session-b',
    ]);
    expect(threads(h).map((t) => [t.props.sessionId, t.props.active])).toEqual([
      ['session-a', false],
      ['session-b', true],
    ]);
    expect(threads(h).every((t) => t.props.head)).toBe(true);
    expect(nodes(h.value).some((n) => n.type === 'aside')).toBe(false);
    expect(
      nodes(h.value).some((n) => typeof n.type === 'function' && n.type.name === 'SessionCard'),
    ).toBe(false);
  });

  it("sends each pane's message to its own session", async () => {
    const h = screen();
    for (const [i, id] of [
      [0, 'session-a'],
      [1, 'session-b'],
    ] as const) {
      const pane = mount(() => Thread(threads(h)[i]!.props));
      expect(nodes(pane.value).some((n) => (n.type as any)?.name === 'SessionHeader')).toBe(false);
      const box = draw(named(pane.value, 'SessionCompose'));
      find(box.value, (n) => n.type === 'textarea').props.onChange({
        target: { value: `to ${id}` },
      });
      box.render();
      find(box.value, (n) => n.type === 'textarea').props.onKeyDown({
        key: 'Enter',
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        nativeEvent: { isComposing: false },
        preventDefault() {},
      });
      await box.flush();
    }
    expect(command.mock.calls.map(([c]) => [c.type, c.input.session_id, c.input.input])).toEqual([
      ['session.send', 'session-a', 'to session-a'],
      ['session.send', 'session-b', 'to session-b'],
    ]);
  });
});

const {} = await import('@/screens/sessions/model');
const { SessionListRow } = await import('@/screens/sessions/SessionRow');
const {} = await import('@/screens/sessions/SessionHeader');
const {} = await import('@/components/Menu');

const labels = (tree: any) =>
  nodes(tree)
    .filter((n) => typeof n.type !== 'string' && typeof n.props.onClick === 'function')
    .map((n) => text(nodes(n.props.children).find((c) => c.props.className === 'mn-tx') ?? n));
const entry = (tree: any, label: string) =>
  nodes(tree).find(
    (n) =>
      typeof n.type !== 'string' &&
      typeof n.props.onClick === 'function' &&
      text(nodes(n.props.children).find((c) => c.props.className === 'mn-tx') ?? n) === label,
  )!;

describe('ways to open a session beside', () => {
  beforeEach(() => {
    mock.board = {
      board: {
        cursor: 1,
        projects: [],
        workspaces: [],
        sessions: [session('session-a'), session('session-b'), session('session-c')],
        session_turns: [],
      },
      events: [],
      resync: 0,
      status: { state: 'live' },
      refresh() {},
    };
  });
  afterEach(() => unmountAll());

  it('opens a row beside the shown session from its menu or an ⌥ click, but not the shown ones', () => {
    stubWindow();
    const row = (id: string) =>
      mount(() => SessionListRow({ session: listed(id), on: false, now: 0, onSelect() {} }));
    expect(labels(row('session-a').value)).not.toContain(zh('sessions.split.openBeside'));
    entry(row('session-b').value, zh('sessions.split.openBeside')).props.onClick();
    expect(shell()).toMatchObject({ sessionId: 'session-a', splitId: 'session-b' });
    expect(labels(row('session-b').value)).not.toContain(zh('sessions.split.openBeside'));
    named(row('session-c').value, 'SessionRowButton').props.onSelect({
      altKey: true,
      metaKey: false,
    });
    expect(shell().splitId).toBe('session-c');
  });
});

describe('a project with no session', () => {
  beforeEach(() => {
    stubWindow();
    mock.board = {
      board: { cursor: 1, projects: [], workspaces: [], sessions: [], session_turns: [] },
      events: [],
      resync: 0,
      status: { state: 'live' },
      refresh() {},
    };
    useShell.setState({ sessionId: null, splitId: null });
  });
  afterEach(() => unmountAll());

  it('stays on the project page with the new-session box in it, also once a new session is asked for', async () => {
    const { NewSession } = await import('@/screens/sessions/NewSession');
    const page = () => {
      const h = screen(list([]));
      return find(h.value, (n) => n.type === NewSession);
    };
    expect(page().props.onClose).toBeUndefined();
    shell().startNewSession();
    expect(page().props.onClose).toBeUndefined();
  });
});
