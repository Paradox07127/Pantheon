import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { SessionTurn } from '@pantheon/domain';
import type { WorkbenchSession } from '@pantheon/protocol';
import { find, named, nodes, text, mount, unmountAll } from './web-hook-host.js';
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
import { buildTranscript } from '@/data/transcript';
import { usePrefill } from '@/screens/sessions/parts';
import { ThreadTurn } from '@/screens/sessions/SessionsScreen';
import { zh } from './i18n-setup.js';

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
const sessionTurn = (extra: Partial<SessionTurn> = {}): SessionTurn =>
  ({
    id: 'turn-a',
    project_id: 'project-a',
    session_id: 'session-a',
    revision: 1,
    created_at: 1,
    updated_at: 1,
    input: 'Tighten the release notes',
    state: 'completed',
    ...extra,
  }) as SessionTurn;

describe('message actions in the thread', () => {
  let results: { ok: boolean; value?: unknown; error?: { code: string; message: string } }[];
  let commands: { type: string; input: unknown; expected_revision: number | null }[];
  let copied: string[];
  const turnHost = (
    session: WorkbenchSession | null,
    turn: SessionTurn = sessionTurn(),
    extra: { events?: unknown[]; after?: string | null } = {},
  ) =>
    mount(() =>
      ThreadTurn({
        view: buildTranscript([turn], (extra.events ?? []) as any).turns[0]!,
        folders: [],
        status: { kind: 'ended', tool: null, since: null },
        fresh: new Set(),
        request: () => null,
        listed: session,
        after: extra.after ?? null,
      }),
    );
  /** The body of a component the tree holds as an element. */
  const body = (tree: unknown, name: string) => {
    const node = named(tree as any, name);
    return mount(() => (node.type as (props: unknown) => ReactNode)(node.props));
  };
  // The copy button names itself; its label is read where it is clicked.
  const labels = (tree: unknown) =>
    nodes(tree as any).flatMap((n) =>
      n.type === 'button'
        ? [n.props['aria-label']]
        : (n.type as any)?.name === 'CopyButton'
          ? [zh('sessions.thread.copy')]
          : [],
    );
  const button = (tree: unknown, label: string): ReactElement<any> =>
    find(tree as any, (n) => n.type === 'button' && n.props['aria-label'] === label);
  const titled = (tree: unknown, label: string): ReactElement<any> =>
    find(tree as any, (n) => n.type === 'button' && text(n) === label);

  beforeEach(() => {
    commands = [];
    results = [];
    copied = [];
    mock.board = {
      board: {
        sessions: [{ id: 'session-a', revision: 7, runtime: 'claude' }],
        session_turns: [],
        projects: [],
        workspaces: [],
        cursor: 1,
      },
      events: [],
      status: { state: 'live' },
      resync: 0,
      refresh() {},
    };
    mock.shell = {};
    vi.stubGlobal('window', {
      pantheon: {
        command: vi.fn(async (command: any) => {
          commands.push(command);
          return results.shift() ?? { ok: true, value: {} };
        }),
        query: vi.fn(async () => ({ ok: true, value: {} })),
      },
      addEventListener() {},
      removeEventListener() {},
    });
    vi.stubGlobal('navigator', {
      clipboard: { writeText: vi.fn(async (value: string) => void copied.push(value)) },
    });
  });
  afterEach(() => {
    unmountAll();
    vi.unstubAllGlobals();
  });

  it('offers copy, rewrite, roll back, fork and the menu under an ended turn of a live worktree session', () => {
    for (const state of ['idle', 'ready', 'running'] as const)
      expect(labels(body(turnHost(listed(state)).value, 'TurnActions').value)).toEqual([
        zh('sessions.thread.copy'),
        zh('sessions.thread.rewrite'),
        zh('sessions.thread.rollback'),
        zh('sessions.thread.fork'),
        zh('sessions.screen.turnActions'),
      ]);
  });

  it('rolls the session back to before the turn once confirmed, at its revision by then', async () => {
    const actions = body(turnHost(listed('idle')).value, 'TurnActions');
    button(actions.value, zh('sessions.thread.rollback')).props.onClick();
    actions.render();
    mock.board = {
      ...mock.board,
      board: { ...mock.board.board, sessions: [{ id: 'session-a', revision: 9 }] },
    };
    const dialog = named(actions.value, 'RollbackDialog');
    expect(dialog.props.open).toBe(true);
    expect(dialog.props.rewrite).toBe(false);
    const confirm = body(actions.value, 'RollbackDialog');
    titled(confirm.value, zh('sessions.screen.rollback')).props.onClick();
    await confirm.flush();
    expect(commands).toMatchObject([
      {
        type: 'session.rollback',
        input: { session_id: 'session-a', turn_id: 'turn-a' },
        expected_revision: 9,
      },
    ]);
  });

  it('rewrites from the turn: rolls back, then hands its input, files and skills to the composer', async () => {
    usePrefill.setState({ prefill: {} });
    const attachment = {
      id: 'file-a',
      name: 'notes.txt',
      mime: 'text/plain',
      path: '/a/notes.txt',
    };
    const skill = { name: 'review', path: '/skills/review/SKILL.md' };
    const actions = body(
      turnHost(
        listed('idle'),
        sessionTurn({ handoff: 'Earlier record', attachments: [attachment], skills: [skill] }),
      ).value,
      'TurnActions',
    );
    button(actions.value, zh('sessions.thread.rewrite')).props.onClick();
    actions.render();
    const confirm = body(actions.value, 'RollbackDialog');
    expect(text(find(confirm.value, (n) => n.props.className === 'pj-dt'))).toBe(
      zh('sessions.screen.rewriteTitle'),
    );
    titled(confirm.value, zh('sessions.screen.rollbackRewrite')).props.onClick();
    await confirm.flush();
    expect(commands).toMatchObject([
      { type: 'session.rollback', input: { session_id: 'session-a', turn_id: 'turn-a' } },
    ]);
    expect(usePrefill.getState().take('session-a')).toEqual({
      text: 'Tighten the release notes',
      attachments: [attachment],
      skills: [skill],
    });
    expect(usePrefill.getState().take('session-a')).toBeUndefined();
  });

  it('forks from before the turn with its message and files, then opens the new session', async () => {
    const opened: unknown[][] = [];
    mock.shell = { openSession: (...args: unknown[]) => opened.push(args) };
    results.push({ ok: true, value: { id: 'session-fork' } });
    const attachment = { id: 'file-a', name: 'a.txt', mime: 'text/plain', path: '/a.txt' };
    const actions = body(
      turnHost(listed('idle'), sessionTurn({ attachments: [attachment] })).value,
      'TurnActions',
    );
    button(actions.value, zh('sessions.thread.fork')).props.onClick();
    actions.render();
    expect(named(actions.value, 'ForkDialog').props.open).toBe(true);
    const dialog = body(actions.value, 'ForkDialog');
    const input = find(dialog.value, (n) => n.type === 'textarea');
    expect(input.props.value).toBe('Tighten the release notes');
    input.props.onChange({ target: { value: 'Tighten the notes, keep the dates' } });
    dialog.render();
    titled(dialog.value, zh('sessions.thread.forkConfirm')).props.onClick();
    await dialog.flush();
    expect(commands).toMatchObject([
      {
        type: 'session.fork',
        input: {
          session_id: 'session-a',
          before_turn_id: 'turn-a',
          input: 'Tighten the notes, keep the dates',
          attachments: ['file-a'],
        },
        expected_revision: null,
      },
    ]);
    expect(opened).toEqual([['session-fork']]);
  });
});
