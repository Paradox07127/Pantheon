import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@pantheon/domain';
import type { WorkbenchSession } from '@pantheon/protocol';
import { mount, nodes, unmountAll } from './web-hook-host.js';
import { zh } from './i18n-setup.js';
const mock = vi.hoisted(() => ({ board: {} as any, shell: {} as any }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({
  useShell: Object.assign((selector: any) => selector(mock.shell), {
    getState: () => mock.shell,
  }),
}));
vi.mock('@/data/feedback', async (actual) => ({
  ...(await actual<object>()),
  useFeedback: (selector: any) => selector({ items: {} }),
}));
vi.mock('@/data/facts-read', async (actual) => ({
  ...(await actual<object>()),
  useFactsRead: () => ({
    read: null,
    error: null,
    loading: false,
    unavailable: false,
    reload() {},
  }),
}));
import { sessionMenu, type SessionMenuEntry } from '@/screens/sessions/model';
import { SessionCard, SessionInspector } from '@/screens/sessions/SessionsScreen';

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
  workspace_kind: 'in_place',
  state,
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-11-03T00:00:00.000Z',
  changes: null,
  merge: null,
  ...extra,
});
const workspace = { id: 'workspace-a', path: '/work/a', base_sha: 'abc1234' };
const menu = (key: string) => zh(`sessions.model.menu.${key}`);
const rowMenu = (key: string) => zh(`sessions.rowMenu.${key}`);
const sub = (label: string, items: string[]) => `${label} ▸ ${items.join(', ')}`;
const openIn = sub(rowMenu('openIn'), ['editor', 'terminal', 'fileManager'].map(rowMenu));
const copy = (path: string) =>
  sub(menu('copy'), [
    menu(path),
    menu('copySessionId'),
    menu('copyBaseCommit'),
    zh('sessions.export.copyMarkdown'),
    zh('sessions.export.exportMarkdown'),
  ]);
const shape = (groups: SessionMenuEntry[][]) =>
  groups.map((group) =>
    group.map((entry) =>
      'items' in entry
        ? `${entry.label} ▸ ${entry.items.map((i) => i.label).join(', ')}`
        : entry.label,
    ),
  );
const boardSession = {
  id: 'session-a',
  revision: 5,
  project_id: 'project-a',
  runtime: 'claude',
  state: 'open',
  turn_count: 1,
  workspace_id: 'workspace-a',
} as Session;

describe('menu of a session in its own folder', () => {
  it('leaves out checks, merge and discard, and copies the folder', () => {
    expect(shape(sessionMenu(listed('ready'), { workspace }))).toEqual([
      [rowMenu('open')],
      ['rename', 'pin', 'snooze', 'markUnread'].map(menu),
      [openIn, copy('copyFolder')],
      ['archive', 'delete'].map(menu),
    ]);
  });
});

describe('a session in its own folder on screen', () => {
  let logins: unknown[];
  beforeEach(() => {
    logins = [];
    mock.board = {
      board: {
        sessions: [boardSession],
        session_turns: [],
        projects: [],
        workspaces: [workspace],
        cursor: 1,
      },
      events: [],
      status: { state: 'live' },
      resync: 0,
      refresh() {},
    };
    mock.shell = { sessionId: 'session-a', followFirstSession: vi.fn(), openSession: vi.fn() };
    vi.stubGlobal('window', {
      pantheon: {
        command: vi.fn(async () => ({ ok: true, value: {} })),
        query: vi.fn(async () => ({ ok: true, value: {} })),
        runtimeLogin: vi.fn(async (runtime: unknown) => {
          logins.push(runtime);
          return { ok: true, value: undefined };
        }),
      },
      addEventListener() {},
      removeEventListener() {},
    });
  });
  afterEach(() => {
    unmountAll();
    vi.unstubAllGlobals();
  });

  const inspector = (s: WorkbenchSession) =>
    mount(() =>
      SessionInspector({
        sessionId: 'session-a',
        listed: s,
        session: boardSession,
        panels: ['changes', 'checks', 'plan'],
        onOpen() {},
        onClose() {},
        onView: () => {},
      }),
    );
  const queried = () =>
    (window.pantheon!.query as ReturnType<typeof vi.fn>).mock.calls.map(([method]) => method);
  const tab = {
    changes: zh('sessions.screen.tabChanges'),
    checks: zh('sessions.screen.tabChecks'),
    plan: zh('sessions.panel.dock.plan'),
  };
  const tabLabels = (tree: unknown) =>
    nodes(tree as any)
      .filter((n) => n.type === 'section')
      .map((n) => n.props['aria-label']);

  it('reads its diff but neither gates nor the merge preflight, and shows no checks or merge bar', async () => {
    const h = inspector(listed('idle'));
    await h.flush();
    expect(queried()).toContain('session.diff');
    expect(queried()).not.toContain('session.gates');
    expect(queried()).not.toContain('session.gates.history');
    expect(queried()).not.toContain('session.preflight');
    expect(tabLabels(h.value)).toEqual([tab.changes, tab.plan]);
    expect(
      nodes(h.value).some((n) => typeof n.type === 'function' && n.type.name === 'MergeBar'),
    ).toBe(false);
    const card = mount(() =>
      SessionCard({
        sessionId: 'session-a',
        listed: listed('idle'),
        session: boardSession,
        onTab() {},
      }),
    );
    await card.flush();
    expect(queried()).not.toContain('session.preflight');
    expect(
      nodes(card.value).some((n) => typeof n.type === 'function' && n.type.name === 'MergeBar'),
    ).toBe(false);
  });
});
