import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { WorkbenchSession } from '@pantheon/protocol';
import { find, mount, named, text, unmountAll } from './web-hook-host.js';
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
vi.mock('@/components/Toast', () => ({ toast: vi.fn(() => 'toast') }));
import { toast } from '@/components/Toast';
import { sessionMenu, sidebarGroups } from '@/screens/sessions/model';
import { SessionListRow } from '@/screens/sessions/SessionsScreen';

const menu = (key: string) => zh(`sessions.model.menu.${key}`);
const group = (key: string) => zh(`sessions.model.group.${key}`);

const session = (
  id: string,
  state: WorkbenchSession['state'],
  extra: Partial<WorkbenchSession> = {},
): WorkbenchSession => ({
  id,
  created_at: '2026-01-01T00:00:00.000Z',
  title: `title of ${id}`,
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: `workspace-${id}`,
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

describe('pinned and archived groups', () => {
  it('lists the pinned sessions that are not archived in a group of their own at the top, and the archived only when shown', () => {
    const list = [
      session('running', 'running'),
      session('pinned-ended', 'merged', {
        pinned_at: '2026-01-01T00:00:00.000Z',
        last_activity_at: '2026-01-02T00:00:00.000Z',
      }),
      session('pinned-waiting', 'waiting', {
        pinned_at: '2026-01-02T00:00:00.000Z',
        last_activity_at: '2026-01-03T00:00:00.000Z',
      }),
      session('pinned-archived', 'failed', {
        pinned_at: '2026-01-01T00:00:00.000Z',
        archived_at: '2026-01-03T00:00:00.000Z',
      }),
    ];
    const shown = (archived: boolean) =>
      sidebarGroups(list, { grouping: 'state', sort: 'activity', archived }).map((g) => [
        g.key,
        g.label,
        g.folded,
        g.rows.map((r) => r.session.id),
      ]);
    expect(shown(true)).toEqual([
      ['pinned', group('pinned'), false, ['pinned-waiting', 'pinned-ended']],
      ['working', group('working'), false, ['running']],
      ['archived', group('archived'), true, ['pinned-archived']],
    ]);
    expect(shown(false).map(([key]) => key)).toEqual(['pinned', 'working']);
  });
});

describe('session menu', () => {
  const items = (s: WorkbenchSession) =>
    sessionMenu(s)
      .flat()
      .flatMap((entry) => ('items' in entry ? [] : [entry]));

  it('turns delete off for a merged session and says why', () => {
    expect(items(session('a', 'merged')).at(-1)).toMatchObject({
      label: menu('delete'),
      danger: true,
      reason: menu('mergedArchiveOnly'),
    });
    expect(items(session('a', 'discarded')).at(-1)).not.toHaveProperty('reason');
  });
});

describe('session row actions', () => {
  let commands: { type: string; input: unknown; expected_revision: number | null }[];
  const item = (tree: unknown, label: string) =>
    find(tree as any, (n) => n.props.onClick && text(n) === label && n.type !== 'button');

  beforeEach(() => {
    commands = [];
    mock.board = {
      board: {
        sessions: [{ id: 'a', revision: 5 }],
        session_turns: [],
        projects: [],
        workspaces: [],
        cursor: 1,
      },
      events: [],
      status: { state: 'live' },
      cursor: 1,
      resync: 0,
      refresh() {},
    };
    mock.shell = { sessionId: 'a', followFirstSession: vi.fn() };
    vi.stubGlobal('window', {
      pantheon: {
        command: vi.fn(async (command: any) => {
          commands.push(command);
          return { ok: true, value: {} };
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

  const row = (listed: WorkbenchSession, on = true) =>
    mount(() => SessionListRow({ session: listed, on, now: 0, onSelect() {} }));

  it('confirms delete in a dialog and then shows the next session', async () => {
    const h = row(session('a', 'discarded'));
    item(h.value, menu('delete')).props.onClick();
    await h.flush();
    const dialog = named(h.value, 'DeleteDialog');
    expect(dialog.props.open).toBe(true);
    const confirm = mount(() => (dialog.type as (props: unknown) => ReactNode)(dialog.props));
    expect(text(find(confirm.value, (n) => n.props.className === 'pj-dt'))).toBe(
      '删除「title of a」？',
    );
    expect(text(confirm.value)).toContain(zh('sessions.screen.deleteBody'));
    expect(commands).toEqual([]);
    find(
      confirm.value,
      (n) => n.type === 'button' && text(n) === zh('sessions.screen.delete'),
    ).props.onClick();
    await confirm.flush();
    await h.flush();
    expect(commands).toMatchObject([
      { type: 'session.delete', input: { session_id: 'a' }, expected_revision: 5 },
    ]);
    expect(mock.shell.followFirstSession).toHaveBeenCalledOnce();
    expect(named(h.value, 'DeleteDialog').props.open).toBe(false);
  });

  it('archives the shown session, then shows the next one, and undo opens it again', async () => {
    mock.shell.openSession = vi.fn();
    // The archive answers with the archived session, whose revision the undo restores at.
    vi.mocked(window.pantheon!.command).mockImplementation(async (command: any) => {
      commands.push(command);
      return { ok: true, value: { id: 'a', revision: 6 } };
    });
    const h = row(session('a', 'discarded'));
    item(h.value, menu('archive')).props.onClick();
    await h.flush();
    expect(commands).toMatchObject([{ type: 'session.archive', input: { session_id: 'a' } }]);
    expect(mock.shell.followFirstSession).toHaveBeenCalledOnce();
    vi.mocked(toast).mock.calls.at(-1)![0].action!.run();
    await h.flush();
    expect(commands.at(-1)).toMatchObject({
      type: 'session.unarchive',
      input: { session_id: 'a' },
      expected_revision: 6,
    });
    expect(mock.shell.openSession).toHaveBeenCalledWith('a');
  });
});
