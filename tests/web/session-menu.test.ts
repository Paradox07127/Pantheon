import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import type { SessionPreflight, WorkbenchSession } from '@pantheon/protocol';
import { find, mount, nodes, text, unmountAll } from './web-hook-host.js';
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
import { sessionMenu, type SessionMenuEntry } from '@/screens/sessions/model';
import { SessionListRow } from '@/screens/sessions/SessionsScreen';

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
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-11-03T00:00:00.000Z',
  changes: null,
  merge: null,
  ...extra,
});
const workspace = { id: 'workspace-a', path: '/work/a', base_sha: 'abc1234' };
const shape = (groups: SessionMenuEntry[][]) =>
  groups.map((group) =>
    group.map((entry) =>
      'items' in entry
        ? `${entry.label} ▸ ${entry.items.map((i) => i.label).join(', ')}`
        : entry.label,
    ),
  );
const entry = (groups: SessionMenuEntry[][], label: string) =>
  groups
    .flat()
    .flatMap((e) => ('items' in e ? [e, ...e.items] : [e]))
    .find((e) => e.label === label);

const m = (key: string) => zh(`sessions.model.menu.${key}`);
const rowMenu = (key: string) => zh(`sessions.rowMenu.${key}`);
const COPY = [
  m('copyWorktreePath'),
  m('copySessionId'),
  m('copyBaseCommit'),
  zh('sessions.export.copyMarkdown'),
  zh('sessions.export.exportMarkdown'),
];
const OPEN = ['editor', 'terminal', 'fileManager'].map(rowMenu);
const WHERE = [`${rowMenu('openIn')} ▸ ${OPEN.join(', ')}`, `${m('copy')} ▸ ${COPY.join(', ')}`];

describe('session menu groups', () => {
  it('lists a ready session without stop, with discard when offered', () => {
    expect(
      shape(sessionMenu(listed('ready'), { workspace, discardable: true, unread: true })),
    ).toEqual([
      [rowMenu('open')],
      ['rename', 'pin', 'snooze', 'markRead'].map(m),
      ['runChecks', 'merge'].map(m),
      WHERE,
      ['archive', 'discard', 'delete'].map(m),
    ]);
  });

  it('offers stop only while running, and turns it off while stopping', () => {
    for (const state of ['idle', 'ready', 'waiting', 'merging', 'done'] as const)
      expect(entry(sessionMenu(listed(state), { workspace }), m('stopTurn'))).toBeUndefined();
    expect(entry(sessionMenu(listed('running'), { workspace }), m('stopTurn'))).toMatchObject({
      command: 'session.interrupt',
      input: { session_id: 'session-a' },
    });
    expect(
      entry(sessionMenu(listed('running', { stopping: true }), { workspace }), m('stopTurn')),
    ).toMatchObject({ reason: m('stopping') });
  });
});

describe('session menu in the row and the header', () => {
  let commands: { type: string; input: unknown }[];
  let clipboard: ReturnType<typeof vi.fn>;
  let preflight: SessionPreflight;
  const items = (tree: unknown): ReactElement<any>[] =>
    nodes(tree as any).filter(
      (n) =>
        typeof n.type !== 'string' &&
        (typeof n.props.onClick === 'function' || n.props.disabled === true) &&
        n.props['aria-label'] === undefined,
    );
  const item = (tree: unknown, label: string) => items(tree).find((n) => text(n) === label)!;

  beforeEach(() => {
    commands = [];
    preflight = {
      target_branch: 'main',
      source_root: '/repo',
      commit_count: 2,
      files_changed: 3,
      worktree_clean: true,
      source_clean: true,
      conflicts: { state: 'none' },
      gate: { configured_total: 1, last: 'passed' },
      can_merge: false,
      blocked_reason: 'no_changes',
    };
    mock.board = {
      board: {
        sessions: [{ id: 'session-a', revision: 5 }],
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
    clipboard = vi.fn(async () => {});
    vi.stubGlobal('window', {
      pantheon: {
        command: vi.fn(async (command: any) => {
          commands.push(command);
          return { ok: true, value: {} };
        }),
        query: vi.fn(async () => ({ ok: true, value: preflight })),
      },
      addEventListener() {},
      removeEventListener() {},
    });
    vi.stubGlobal('navigator', { clipboard: { writeText: clipboard } });
  });
  afterEach(() => {
    unmountAll();
    vi.unstubAllGlobals();
  });

  const row = (s: WorkbenchSession) =>
    mount(() => SessionListRow({ session: s, on: true, now: 0, onSelect() {} }));

  it('copies the worktree path, the session id and the base commit', async () => {
    const h = row(listed('ready'));
    const sub = find(h.value, (n) => n.props.label === m('copy'));
    for (const label of COPY.slice(0, 3)) item(sub, label).props.onClick();
    await h.flush();
    expect(clipboard.mock.calls).toEqual([['/work/a'], ['session-a'], ['abc1234']]);
  });

  it('stops the running turn and runs checks at the board revision', async () => {
    const h = row(listed('running'));
    item(h.value, m('stopTurn')).props.onClick();
    item(h.value, m('runChecks')).props.onClick();
    await h.flush();
    expect(commands).toMatchObject([
      { type: 'session.interrupt', input: { session_id: 'session-a' }, expected_revision: 5 },
      { type: 'session.gates.run', input: { session_id: 'session-a' }, expected_revision: 5 },
    ]);
  });
});
