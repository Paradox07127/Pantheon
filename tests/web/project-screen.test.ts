import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@pantheon/domain';
import type { ChangeRow, ProjectSummary, WorkbenchSession } from '@pantheon/protocol';
import { mount, nodes, text, unmountAll } from './web-hook-host.js';

const mock = vi.hoisted(() => ({
  board: {} as any,
  plan: { read: null, error: null, loading: false, unavailable: false, stale: false } as any,
  summaries: null as ProjectSummary[] | null,
}));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
vi.mock('@/data/board', async (actual) => ({
  ...(await actual<object>()),
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/data/commands', async (actual) => ({
  ...(await actual<object>()),
  runCommand: vi.fn(async () => ({ ok: true, value: null })),
}));
vi.mock('@/data/project-plan', () => ({
  useProjectPlan: () => ({ ...mock.plan, reload() {} }),
}));
vi.mock('@/data/project-resident', () => ({
  // Read, with no resident: the main agent is the one active last.
  useProjectResident: () => ({
    read: {
      session_id: null,
      since: null,
      turns: { pantheon: 0, user: 0 },
      budget: null,
      wakes: [],
    },
    error: null,
    loading: false,
    reload() {},
  }),
}));
vi.mock('@/data/projects-summary', () => ({
  useProjectsSummary: () => ({ data: mock.summaries, loading: false, error: null }),
}));
vi.mock('@/data/project-overlap', () => ({
  useProjectOverlap: () => ({ read: null, error: null, reload() {} }),
}));
import { runCommand } from '@/data/commands';
import { useDrafts } from '@/data/drafts';
import { AgentList } from '@/screens/project/AgentList';
import { ConductorComposer } from '@/screens/project/ConductorComposer';
import { mainAgent } from '@/screens/project/project-model';
import { ChangeLine, UnplannedList } from '@/screens/project/UnplannedList';
import { useShell } from '@/store';
import { zh, zhf } from './i18n-setup.js';

const listed = (id: string, extra: Partial<WorkbenchSession> = {}): WorkbenchSession => ({
  id,
  created_at: '2026-11-20T09:00:00.000Z',
  title: `title of ${id}`,
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: `workspace-${id}`,
  workspace_kind: 'linked_worktree',
  state: 'idle',
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-11-20T10:00:00.000Z',
  changes: null,
  merge: null,
  ...extra,
});

const onBoard = (id: string, state: Session['state'], revision = 3): Session =>
  ({
    id,
    revision,
    project_id: 'alpha',
    runtime: 'claude',
    state,
    turn_count: 1,
  }) as Session;

const summary: ProjectSummary = {
  project_id: 'alpha',
  name: 'Alpha',
  counts: { running: 2, waiting: 1, ready: 0, failed: 3 },
  merged_today: 0,
  needs_you: 2,
  last_activity_at: '2026-11-20T10:00:00.000Z',
  waiting: { by_decision: {}, longest_wait_ms: 18 * 60_000 },
};

const row = (id: string, title: string, extra: Partial<ChangeRow> = {}): ChangeRow => ({
  id,
  kind: 'session',
  title,
  runtime: 'claude',
  status: 'ready',
  gate: { state: 'passed' },
  changes: { files: 2, additions: 12, deletions: 12 },
  updated_at: '2026-11-20T10:00:00.000Z',
  ...extra,
});

const clipText = (tree: unknown) =>
  nodes(tree as ReactElement)
    .filter((n) => typeof n.type === 'function' && n.type.name === 'Clip')
    .map((n) => n.props.text as string);

beforeEach(() => {
  mock.board = {
    board: { cursor: 1, projects: [], sessions: [], workspaces: [], session_turns: [] },
    events: [],
    reads: {},
    status: { state: 'live' },
    resync: 0,
  };
  mock.plan = { read: null, error: null, loading: false, unavailable: false, stale: false };
  mock.summaries = [summary];
  useDrafts.setState({ drafts: {}, answers: {} });
  useShell.setState({ screen: 'project', sessionId: null });
  vi.mocked(runCommand).mockClear();
});
afterEach(() => unmountAll());

describe('the main agent', () => {
  it.each([
    [
      'takes the most recently active of several main agents',
      [
        listed('older', { conductor: true, last_activity_at: '2026-11-20T08:00:00.000Z' }),
        listed('newer', { conductor: true, last_activity_at: '2026-11-20T09:00:00.000Z' }),
        listed('worker', { last_activity_at: '2026-11-20T11:00:00.000Z' }),
      ],
      'newer',
    ],
    [
      'leaves out a closed main agent',
      [
        listed('ended', { conductor: true, state: 'done' }),
        listed('crashed', { conductor: true, state: 'failed' }),
        listed('open', { conductor: true, last_activity_at: '2026-11-19T10:00:00.000Z' }),
      ],
      'open',
    ],
    [
      'leaves out an archived main agent',
      [
        listed('archived', { conductor: true, archived_at: '2026-11-20T10:30:00.000Z' }),
        listed('kept', { conductor: true, last_activity_at: '2026-11-19T10:00:00.000Z' }),
      ],
      'kept',
    ],
    ['is none without a main agent', [listed('worker')], null],
    [
      'is none when every main agent is closed or archived',
      [
        listed('ended', { conductor: true, state: 'merged' }),
        listed('archived', { conductor: true, archived_at: '2026-11-20T10:30:00.000Z' }),
      ],
      null,
    ],
  ] as const)('%s', (_name, sessions, expected) => {
    expect(mainAgent(sessions as readonly WorkbenchSession[])?.id ?? null).toBe(expected);
  });
});

describe('the message box to the main agent', () => {
  const box = (main: WorkbenchSession) => mount(() => ConductorComposer({ main }) as ReactElement);
  const textarea = (tree: unknown) =>
    nodes(tree as ReactElement).find(
      (n) => n.type === 'textarea' && n.props['aria-label'] === zh('project.composer.message'),
    )!;
  const send = (tree: unknown) =>
    nodes(tree as ReactElement).find(
      (n) => n.type === 'button' && n.props['aria-label'] === zh('project.composer.send'),
    )!;

  it.each([
    ['sends to an idle main agent', 'idle', 'open', 'session.send'],
    ['steers a running main agent', 'running', 'running', 'session.steer'],
  ] as const)('%s', async (_name, listedState, boardState, command) => {
    mock.board.board.sessions = [onBoard('lead', boardState, 9)];
    const h = box(listed('lead', { conductor: true, state: listedState }));
    expect(textarea(h.value).props.placeholder).toBe(
      zhf('project.composer.placeholder', { title: 'title of lead' }),
    );
    const message = 'Split the parser first.\nThen the printer.';
    textarea(h.value).props.onChange({ target: { value: message } });
    h.render();
    send(h.value).props.onClick();
    await h.flush();
    expect(runCommand).toHaveBeenCalledWith(command, { session_id: 'lead', input: message }, 9);
    expect(textarea(h.value).props.value).toBe('');
  });
});

describe('the agent list', () => {
  const lead = listed('lead', {
    conductor: true,
    recap: { headline: 'Waiting for the schema', happened: '', at: 1 },
    context: { used_tokens: 41, window_tokens: 100 },
  });
  const sessions = [
    lead,
    listed('schema', {
      spawned_by: { session_id: 'lead' },
      state: 'running',
      last_turn: { id: 't1', state: 'running' },
    }),
    listed('migration', {
      spawned_by: { session_id: 'lead' },
      state: 'waiting',
      waiting: 1,
      last_turn: { id: 't2', state: 'completed' },
    }),
    listed('mine'),
    listed('elsewhere', { spawned_by: { session_id: 'other-lead' } }),
  ];
  const rows = (tree: unknown) => nodes(tree as ReactElement).filter((n) => n.type === 'button');

  it('lists the main agent first, then the sessions it spawned, and no other session', () => {
    const h = mount(() => AgentList({ main: lead, sessions }) as ReactElement);
    expect(rows(h.value).map((b) => clipText(b)[0])).toEqual([
      'title of lead',
      'title of schema',
      'title of migration',
    ]);
    expect(clipText(rows(h.value)[0])).toContain('Waiting for the schema');
    rows(h.value)[1]!.props.onClick();
    expect(useShell.getState()).toMatchObject({ screen: 'sessions', sessionId: 'schema' });
  });
});

describe('the unplanned list', () => {
  const rows = [
    row('session:bump', 'Bump vitest to 3.2'),
    row('landing:hotfix', 'Hotfix without a session', { kind: 'branch', runtime: undefined }),
  ];

  it('has one row per unplanned change and opens the session of a row', () => {
    const h = mount(() => UnplannedList({ rows }) as ReactElement);
    expect(text(h.value)).toContain(zh('project.unplanned.title'));
    const lines = nodes(h.value)
      .filter((n) => n.type === ChangeLine)
      .map((n) => ChangeLine(n.props));
    expect(lines.map((line) => clipText(line)[0])).toEqual([
      'Bump vitest to 3.2',
      'Hotfix without a session',
    ]);
    const open = nodes(lines[0]).find((n) => n.type === 'button')!;
    open.props.onClick();
    expect(useShell.getState()).toMatchObject({ screen: 'sessions', sessionId: 'bump' });
    expect(nodes(lines[1]).some((n) => n.type === 'button')).toBe(false);
  });

  it('leaves out a zero diff and a gate that never ran', () => {
    const empty = ChangeLine({
      row: row('session:idle', 'Idle change', {
        gate: { state: 'none' },
        changes: { files: 0, additions: 0, deletions: 0 },
      }),
    });
    const full = ChangeLine({ row: rows[0]! });
    const cells = (line: unknown) =>
      nodes(line as ReactElement)
        .map((n) => n.props.className)
        .filter((c) => c === 'pj-diff' || c === 'pj-gate');
    expect(cells(empty)).toEqual([]);
    expect(cells(full)).toEqual(['pj-diff', 'pj-gate']);
  });
});
