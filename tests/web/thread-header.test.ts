import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { Session } from '@pantheon/domain';
import type { WorkbenchSession } from '@pantheon/protocol';
import { find, HookHost, mount, named, nodes, text, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({ board: {} as any }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({
  useShell: Object.assign((selector: any) => selector({}), { getState: () => ({}) }),
}));
import { SessionHeader } from '@/screens/sessions/SessionsScreen';
import type { Panel } from '@/screens/sessions/inspector-model';
import { zh } from './i18n-setup.js';

type Listener = (e: KeyboardEvent) => void;

let commands: { type: string; input: unknown }[];
let listeners: Listener[];
let bridge: Record<string, ReturnType<typeof vi.fn>>;
let clipboard: ReturnType<typeof vi.fn>;

beforeEach(() => {
  commands = [];
  listeners = [];
  mock.board = {
    board: {
      sessions: [],
      session_turns: [],
      projects: [],
      workspaces: [{ id: 'workspace-a', path: '/work/a' }],
      cursor: 1,
    },
    events: [],
    status: { state: 'live' },
    resync: 0,
    refresh() {},
  };
  const ok = async () => ({ ok: true, value: null });
  bridge = {
    command: vi.fn(async (command: any) => {
      commands.push(command);
      return { ok: true, value: {} };
    }),
    query: vi.fn(ok),
    openInEditor: vi.fn(ok),
    openInTerminal: vi.fn(ok),
    revealPath: vi.fn(ok),
  };
  clipboard = vi.fn(async () => {});
  vi.stubGlobal('window', {
    pantheon: bridge,
    addEventListener: (type: string, fn: Listener) => type === 'keydown' && listeners.push(fn),
    removeEventListener: (type: string, fn: Listener) => {
      if (type === 'keydown') listeners = listeners.filter((l) => l !== fn);
    },
  });
  vi.stubGlobal('navigator', { userAgent: 'Macintosh', clipboard: { writeText: clipboard } });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

const listed = (
  state: WorkbenchSession['state'],
  extra: Partial<WorkbenchSession> = {},
): WorkbenchSession => ({
  id: 'session-a',
  created_at: '2026-11-03T00:00:00.000Z',
  title: 'Release notes',
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: 'workspace-a',
  workspace_kind: 'linked_worktree',
  state,
  waiting: state === 'waiting' ? 1 : 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-11-03T00:00:00.000Z',
  changes: null,
  merge: null,
  ...extra,
});
const session = (extra: Partial<Session> = {}): Session => ({
  id: 'session-a',
  revision: 4,
  project_id: 'project-a',
  runtime: 'claude',
  state: 'open',
  turn_count: 1,
  workspace_id: 'workspace-a',
  ...extra,
});

function header(
  props: {
    session?: Session;
    listed?: WorkbenchSession;
    panels?: readonly Panel[];
    onPanel?: (tab: Panel) => void;
  } = {},
) {
  return mount(() =>
    SessionHeader({
      session: props.session ?? session(),
      listed: props.listed ?? listed('idle'),
      title: 'Release notes',
      panels: props.panels ?? ['changes'],
      onPanel: props.onPanel ?? (() => {}),
      overview: true,
    }),
  );
}

const button = (h: HookHost<any>, label: string) =>
  nodes(h.value).find((n) => n.type === 'button' && text(n).trim() === label);
/** Renders a part of the header, such as one of its menus, with the props the header gave it. */
const part = (h: HookHost<any>, name: string) => {
  const element = named(h.value, name);
  return mount(() => (element.type as (props: unknown) => ReactNode)(element.props));
};
/** A menu item: a component element with an onClick whose text is the label. */
const item = (h: HookHost<any>, label: string): ReactElement<any> =>
  find(
    h.value,
    (n) => typeof n.type !== 'string' && typeof n.props.onClick === 'function' && text(n) === label,
  );

describe('thread header open items', () => {
  const OPEN = [
    zh('sessions.rowMenu.editor'),
    zh('sessions.rowMenu.terminal'),
    zh('sessions.rowMenu.finder'),
    zh('sessions.model.menu.copyWorktreePath'),
  ];
  const opens = (h: HookHost<any>) => part(h, 'MoreMenu');

  it('opens the worktree of an ended merged session', async () => {
    const h = opens(header({ listed: listed('merged') }));
    for (const label of OPEN) expect(item(h, label).props.disabled).toBe(false);
    for (const label of OPEN) item(h, label).props.onClick();
    await h.flush();
    expect(bridge.openInEditor).toHaveBeenCalledWith('workspace-a');
    expect(bridge.openInTerminal).toHaveBeenCalledWith('workspace-a');
    expect(bridge.revealPath).toHaveBeenCalledWith('/work/a');
    expect(clipboard).toHaveBeenCalledWith('/work/a');
  });
});

describe('thread header title and more menu', () => {
  const baseline = (extra: Partial<Session> = {}) =>
    header({
      session: session({
        state: 'closed',
        workspace_id: undefined,
        baseline: { baseline_id: 'baseline-a' },
        ...extra,
      }),
      listed: listed('done', { workspace_id: null }),
    });
  const offers = (h: HookHost<any>, label: string) =>
    nodes(part(h, 'MoreMenu').value).some(
      (n) =>
        typeof n.type !== 'string' && typeof n.props.onClick === 'function' && text(n) === label,
    );
  it.each([
    { state: 'running' },
    { state: 'reconciling' },
    { stop_pending: true },
    { process_identity: { pid: 123 } },
  ] as Partial<Session>[])(
    'leaves baseline discard out while termination is unconfirmed: %j',
    (active) => {
      expect(offers(baseline(active), zh('sessions.model.menu.discard'))).toBe(false);
    },
  );

  it('offers the discard of a live worktree session in the more menu and confirms it', async () => {
    const h = header({ listed: listed('ready') });
    expect(button(h, zh('sessions.parts.discard'))).toBeUndefined();
    const more = part(h, 'MoreMenu');
    item(more, zh('sessions.model.menu.discard')).props.onClick();
    await more.flush();
    await h.flush();
    const dialog = named(h.value, 'DiscardDialog');
    expect(dialog.props.open).toBe(true);
    expect(dialog.props.description).toBeUndefined();
    const confirm = mount(() => (dialog.type as (props: unknown) => ReactNode)(dialog.props));
    find(
      confirm.value,
      (n) => n.type === 'button' && text(n) === zh('sessions.parts.discard'),
    ).props.onClick();
    await confirm.flush();
    expect(commands).toMatchObject([
      { type: 'session.discard', input: { session_id: 'session-a' } },
    ]);
  });
});
