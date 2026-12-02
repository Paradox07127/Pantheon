import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { Session } from '@pantheon/domain';
import type { WorkbenchSession } from '@pantheon/protocol';
import { type HookHost, find, mount, named, nodes, text, unmountAll } from './web-hook-host.js';
import { zh } from './i18n-setup.js';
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
import { t } from '@/i18n';
import { SessionHeader } from '@/screens/sessions/SessionsScreen';
import { useThreadFind } from '@/screens/sessions/ThreadFind';
import { showThreadTurns } from '@/screens/sessions/trace';

let commands: { type: string; input: unknown }[];
let stored: Map<string, string>;
const FORK = zh('sessions.header.fork');
const CHECKPOINT = zh('sessions.header.checkpoint');

beforeEach(() => {
  commands = [];
  mock.board = {
    board: {
      sessions: [{ id: 'session-a', revision: 6, project_id: 'project-a' }],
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
  stored = new Map();
  vi.stubGlobal('window', {
    innerWidth: 1400,
    pantheon: {
      command: vi.fn(async (command: any) => {
        commands.push(command);
        return { ok: true, value: {} };
      }),
      query: vi.fn(async () => ({ ok: true, value: null })),
    },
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
  showThreadTurns(null);
  useThreadFind.getState().close();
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
  revision: 6,
  project_id: 'project-a',
  runtime: 'claude',
  state: 'open',
  turn_count: 1,
  workspace_id: 'workspace-a',
});
const turn = (id: string, extra: Record<string, unknown> = {}) => ({
  turn: { id, session_id: 'session-a', kind: 'send', state: 'completed', input: id, ...extra },
  at: 1,
  started_at: 1,
  ended_at: 2,
  text: '',
  usage: null,
  end: null,
  items: [],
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
const part = (h: HookHost<any>, name: string) => {
  const element = named(h.value, name);
  return mount(() => (element.type as (props: unknown) => ReactNode)(element.props));
};
const items = (tree: unknown): ReactElement<any>[] =>
  nodes(tree as any).filter(
    (n) =>
      typeof n.type !== 'string' &&
      (typeof n.props.onClick === 'function' || n.props.disabled === true) &&
      n.props['aria-label'] === undefined,
  );
const item = (tree: unknown, label: string) => items(tree).find((n) => text(n) === label);
const menu = (row = listed('session-a')) => part(header({ listed: row }), 'MoreMenu');

describe('header source session', () => {
  it('names the session a fork came from and opens it', () => {
    const h = header({
      listed: listed('session-a', { forked_from: { session_id: 'session-source' } }),
      parent: listed('session-source', { title: 'Source run' }),
    });
    const link = find(
      h.value,
      (n) =>
        n.props['aria-label'] ===
        t({ id: 'sessions.header.forkedFrom', defaultMessage: '' }, { title: 'Source run' }),
    );
    expect(nodes(link).some((n) => (n.type as any)?.name === 'LeadCrown')).toBe(false);
    link.props.onClick();
    expect(mock.shell.openSession).toHaveBeenCalledWith('session-source');
  });
});

describe('header more menu', () => {
  it('forks the session from its current files', () => {
    const h = menu();
    item(h.value, FORK)!.props.onClick();
    h.render();
    const dialog = named(h.value, 'ForkDialog');
    expect(dialog.props).toMatchObject({ open: true, sessionId: 'session-a', before: null });
  });

  it('returns the worktree to before the newest turn once confirmed', async () => {
    showThreadTurns({
      sessionId: 'session-a',
      turns: [
        turn('turn-1'),
        // A steer injected into a running turn: it never ran, so it has no checkpoint.
        { ...turn('turn-steer', { kind: 'steer' }), started_at: null },
        turn('turn-2'),
        turn('turn-3', { rolled_back: true }),
      ] as any,
    });
    const h = menu(listed('session-a', { checkpoint_turn_id: 'turn-2' }));
    item(h.value, CHECKPOINT)!.props.onClick();
    h.render();
    const dialog = part(h, 'RollbackDialog');
    expect(text(dialog.value)).toContain(
      t(
        { id: 'sessions.header.checkpointTitle', defaultMessage: '' },
        { title: 'title of session-a', turn: 2 },
      ),
    );
    expect(text(dialog.value)).toContain(
      t({ id: 'sessions.header.checkpointBody', defaultMessage: '' }, { turn: 2 }),
    );
    find(dialog.value, (n) => n.props.className === 'btn dng').props.onClick();
    await dialog.flush();
    expect(commands).toMatchObject([
      {
        type: 'session.rollback',
        input: { session_id: 'session-a', turn_id: 'turn-2' },
        expected_revision: 6,
      },
    ]);
  });
});
