import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkbenchSession } from '@pantheon/protocol';
import { type HookHost, mount, named, nodes, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({ board: {} as any, shell: {} as any }));
vi.mock('@/data/project-defaults', async (actual) => ({
  ...(await actual<object>()),
  useProjectDefaults: () => ({ data: null, loading: false, error: null, reload() {} }),
  useLastProjectDefaults: () => null,
}));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({
  useShell: Object.assign((selector?: any) => (selector ? selector(mock.shell) : mock.shell), {
    getState: () => mock.shell,
  }),
}));
vi.mock('@/data/feedback', async (actual) => ({
  ...(await actual<object>()),
  useFeedback: (selector: any) => selector({ items: {} }),
}));
import { setAppearance } from '@/data/layout';
import { SessionInspector, SessionsScreen } from '@/screens/sessions/SessionsScreen';
import { zh } from './i18n-setup.js';

const listed = (id: string, extra: Partial<WorkbenchSession> = {}): WorkbenchSession => ({
  id,
  created_at: '2026-11-03T08:00:00.000Z',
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
  last_activity_at: '2026-11-03T08:00:00.000Z',
  changes: null,
  merge: null,
  ...extra,
});

const list = {
  data: [listed('session-a'), listed('session-b'), listed('baseline', { workspace_id: null })],
  loading: false,
  error: null,
  reload() {},
};
const needs = { items: [], loading: false, error: null, reload() {} };

let stored: Map<string, string>;
const screen = () => mount(() => SessionsScreen({ projectId: 'project-a', needs, list }));
const show = (h: HookHost<any>, sessionId: string) => {
  mock.shell = { ...mock.shell, sessionId, sessionOpened: mock.shell.sessionOpened + 1 };
  h.render();
};
const inspector = (h: HookHost<any>) => named(h.value, 'SessionInspector');
// The dock also holds the session overview; only a dock showing the inspector is a panel column.
const column = (h: HookHost<any>) =>
  nodes(h.value).find(
    (n) => n.type === 'aside' && nodes(n.props.children).some((c) => c.type === SessionInspector),
  );

beforeEach(() => {
  mock.board = {
    board: { sessions: [], session_turns: [], projects: [], workspaces: [] },
    events: [],
    status: { state: 'live' },
    cursor: 0,
    resync: 0,
  };
  mock.shell = {
    sessionId: 'session-a',
    sessionGroup: null,
    sessionTab: null,
    sessionOpened: 1,
    followed: null,
    openSettings() {},
    openSession() {},
    followFirstSession() {},
    follow(followed: string | null) {
      mock.shell = { ...mock.shell, followed };
    },
  };
  stored = new Map();
  vi.stubGlobal('window', {
    innerWidth: 1400,
    pantheon: { query: vi.fn(async () => ({ ok: true, value: [] })) },
    addEventListener() {},
    removeEventListener() {},
  });
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  });
  // These cases test the open state, so a wide window opens the inspector by itself.
  setAppearance({ inspector: 'auto' });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('panel open state', () => {
  it('toggles with the panel toggle and closes with its close button', () => {
    const h = screen();
    expect(column(h)).toBeTruthy();
    expect(named(h.value, 'Thread').props.panels).toEqual(['changes']);
    named(h.value, 'Thread').props.onPanel('changes');
    h.render();
    expect(column(h)).toBeUndefined();
    expect(named(h.value, 'Thread').props.panels).toEqual([]);
    named(h.value, 'Thread').props.onPanel('changes');
    h.render();
    expect(column(h)).toBeTruthy();
    inspector(h).props.onClose('changes');
    h.render();
    expect(column(h)).toBeUndefined();
  });
});

describe('panels opened by themselves', () => {
  it('stay shut while the conversation would keep less than 560px, and open on request', () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    const h = screen();
    h.value.props.ref({ clientWidth: 800, clientHeight: 700 });
    h.render();
    expect(column(h)).toBeUndefined();
    expect(named(h.value, 'Thread').props.panels).toEqual([]);
    expect(named(h.value, 'Thread').props.overview).toBe(false);
    expect(nodes(h.value).find((n) => n.type === 'aside')).toBeUndefined();
    named(h.value, 'Thread').props.onPanel('changes');
    h.render();
    expect(column(h)?.props['aria-label']).toBe(zh('sessions.header.panels'));
    expect(named(h.value, 'Thread').props.panels).toEqual(['changes']);
  });
});

describe('panel memory', () => {
  it('remembers the open panels of each session', () => {
    const h = screen();
    inspector(h).props.onOpen('checks');
    h.render();
    show(h, 'session-b');
    expect(inspector(h).props.panels).toEqual(['changes']);
    inspector(h).props.onOpen('plan');
    h.render();
    inspector(h).props.onClose('changes');
    h.render();
    inspector(h).props.onClose('plan');
    h.render();
    expect(column(h)).toBeUndefined();
    show(h, 'session-a');
    expect(column(h)).toBeTruthy();
    expect(inspector(h).props.panels).toEqual(['changes', 'checks']);
    show(h, 'session-b');
    expect(column(h)).toBeUndefined();

    expect(JSON.parse(stored.get('pantheon.inspector.session-a')!)).toEqual({
      panels: ['changes', 'checks'],
      recent: 'checks',
    });
    expect(JSON.parse(stored.get('pantheon.inspector.session-b')!)).toEqual({
      panels: [],
      recent: 'plan',
    });
    mock.shell = { ...mock.shell, sessionId: 'session-a' };
    expect(inspector(screen()).props.panels).toEqual(['changes', 'checks']);
  });
});
