import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { Session } from '@pantheon/domain';
import type { WorkbenchSession } from '@pantheon/protocol';
import { HookHost, find, named, nodes, text, mount, unmountAll } from './web-hook-host.js';
import { zh, zhf } from './i18n-setup.js';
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
import { DEFAULT_SESSION_DISPLAY, setSessionDisplay } from '@/data/session-display';
import { SessionHeader } from '@/screens/sessions/SessionsScreen';

let answers: Record<string, unknown>;
let bridge: Record<string, ReturnType<typeof vi.fn>>;
let stored: Map<string, string>;

beforeEach(() => {
  answers = {};
  mock.board = {
    board: {
      sessions: [],
      session_turns: [],
      projects: [],
      workspaces: [{ id: 'workspace-a', path: '/work/a', source: '/src/a' }],
      cursor: 1,
    },
    events: [],
    status: { state: 'live' },
    cursor: 1,
    resync: 0,
    refresh() {},
  };
  mock.shell = {
    sessionId: 'session-a',
    sessionGroup: null,
    sessionTab: null,
    sessionOpened: 1,
    followed: null,
    openSettings() {},
    openSession: vi.fn(),
    followFirstSession() {},
    follow() {},
  };
  const ok = async () => ({ ok: true, value: null });
  bridge = {
    command: vi.fn(async () => ({ ok: true, value: {} })),
    query: vi.fn(async (method: string) => ({ ok: true, value: answers[method] ?? null })),
    openInEditor: vi.fn(ok),
    openInTerminal: vi.fn(ok),
    revealPath: vi.fn(ok),
  };
  stored = new Map();
  vi.stubGlobal('window', {
    innerWidth: 1400,
    pantheon: bridge,
    addEventListener() {},
    removeEventListener() {},
  });
  vi.stubGlobal('navigator', { userAgent: 'Macintosh', clipboard: { writeText: vi.fn() } });
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  });
  setAppearance({ inspector: 'auto', reading_width: 760 });
});
afterEach(() => {
  unmountAll();
  setSessionDisplay(DEFAULT_SESSION_DISPLAY);
  vi.unstubAllGlobals();
});

const listed = (id: string, extra: Partial<WorkbenchSession> = {}): WorkbenchSession => ({
  id,
  created_at: '2026-11-03T00:00:00.000Z',
  title: `title of ${id}`,
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: 'workspace-a',
  workspace_kind: 'linked_worktree',
  state: 'idle',
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-11-03T00:00:00.000Z',
  changes: null,
  merge: null,
  ...extra,
});
const session = (id: string): Session => ({
  id,
  revision: 4,
  project_id: 'project-a',
  runtime: 'claude',
  state: 'open',
  turn_count: 1,
  workspace_id: 'workspace-a',
});

type HeaderProps = Partial<Parameters<typeof SessionHeader>[0]>;
function header(props: HeaderProps = {}) {
  const row = props.listed ?? listed('session-a');
  return mount(() =>
    SessionHeader({
      session: session(row.id),
      listed: row,
      title: row.title,
      parent: null,
      plan: null,
      panels: [],
      onPanel: vi.fn(),
      overview: true,
      onOverview: vi.fn(),
      ...props,
    }),
  );
}

const labelled = (tree: ReactNode, label: string) =>
  nodes(tree).find((n) => n.props['aria-label'] === label);
const toolbar = (h: HookHost<any>) => find(h.value, (n) => n.props.role === 'toolbar');
const part = (h: HookHost<any>, name: string) => {
  const element = named(h.value, name);
  return mount(() => (element.type as (props: unknown) => ReactNode)(element.props));
};
const item = (h: HookHost<any>, label: string): ReactElement<any> =>
  find(
    h.value,
    (n) => typeof n.type !== 'string' && typeof n.props.onClick === 'function' && text(n) === label,
  );
describe('session bar', () => {
  it('toggles the panel of each pressed or unpressed toggle', () => {
    const onPanel = vi.fn();
    const h = header({ panels: ['changes'], onPanel });
    labelled(toolbar(h), zh('sessions.panel.dock.plan'))!.props.onClick();
    labelled(toolbar(h), zh('sessions.screen.tabChanges'))!.props.onClick();
    labelled(toolbar(h), zh('sessions.panel.dock.trace'))!.props.onClick();
    expect(onPanel.mock.calls).toEqual([['plan'], ['changes'], ['trace']]);
  });

  it('links the session it was forked from and opens it', () => {
    const h = header({
      listed: listed('session-a', { forked_from: { session_id: 'session-lead' } }),
      parent: listed('session-lead', { title: 'Lead plan' }),
    });
    const link = find(h.value, (n) => n.type === 'button' && text(n).includes('Lead plan'));
    expect(link.props['aria-label']).toBe(
      zhf('sessions.header.forkedFrom', { title: 'Lead plan' }),
    );
    link.props.onClick();
    expect(mock.shell.openSession).toHaveBeenCalledWith('session-lead');
  });

  it('offers each way to open the worktree once in the more menu', async () => {
    const more = part(header(), 'MoreMenu');
    // The Open menu's own items open the worktree a second way; the more menu leaves them out.
    expect(
      nodes(more.value).some((n) => typeof n.type === 'function' && n.type.name === 'OpenItems'),
    ).toBe(false);
    const opens = (label: string) =>
      nodes(more.value).filter(
        (n) =>
          typeof n.type !== 'string' && typeof n.props.onClick === 'function' && text(n) === label,
      );
    for (const label of ['openInEditor', 'openInTerminal', 'copyPath'].map((key) =>
      zh(`sessions.screen.${key}`),
    ))
      expect(opens(label!)).toEqual([]);
    const openIn = find(more.value, (n) => n.props.label === zh('sessions.rowMenu.openIn'));
    for (const label of ['editor', 'terminal', 'finder'].map((key) =>
      zh(`sessions.rowMenu.${key}`),
    )) {
      expect(opens(label!)).toHaveLength(1);
      expect(nodes(openIn).includes(opens(label!)[0]!)).toBe(true);
      expect(opens(label!)[0]!.props.disabled).toBe(false);
    }
    opens(zh('sessions.rowMenu.editor')!)[0]!.props.onClick();
    await more.flush();
    expect(bridge.openInEditor).toHaveBeenCalledWith('workspace-a');
    for (const label of [zh('sessions.model.menu.pin'), zh('sessions.model.menu.archive')])
      expect(item(more, label!)).toBeTruthy();
  });
});

describe('remote pull in the session bar', () => {
  const at = '2026-11-14T00:00:00.000Z';
  const remote = (pull: WorkbenchSession['remote_pull']) =>
    header({ listed: listed('session-remote', { device_id: 'ws', remote_pull: pull }) });
  const pull = (h: HookHost<any>) =>
    nodes(h.value).some((n) => typeof n.type === 'function' && n.type.name === 'RemotePull')
      ? part(h, 'RemotePull')
      : null;
  const reconnect = (h: HookHost<any>) =>
    find(h.value, (n) => n.type === 'button' && text(n) === zh('sessions.header.reconnect'));

  it('sends reconnect once, busy meanwhile, and shows why it failed', async () => {
    let answer!: (result: unknown) => void;
    bridge.command!.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const h = pull(remote({ status: 'failed', changed_at: at, reason: 'host unreachable' }))!;
    reconnect(h).props.onClick();
    await h.flush();
    expect(bridge.command).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session.reconnect',
        input: { session_id: 'session-remote' },
      }),
    );
    expect(reconnect(h).props).toMatchObject({ 'aria-busy': true, disabled: true });
    answer({ ok: false, error: { code: 'remote_pull_failed', message: 'device offline' } });
    await h.flush();
    expect(reconnect(h).props).toMatchObject({ 'aria-busy': false, disabled: false });
    const alert = find(h.value, (n) => n.props.role === 'alert');
    expect(text(alert)).toBe('device offline');
    expect(bridge.command).toHaveBeenCalledTimes(1);
  });
});
