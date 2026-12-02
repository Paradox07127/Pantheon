import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { Session } from '@pantheon/domain';
import type { SessionGates, SessionPreflight, WorkbenchSession } from '@pantheon/protocol';
import { find, named, nodes, text, mount, unmountAll } from './web-hook-host.js';

const mock = vi.hoisted(() => ({
  board: {} as any,
  shell: {} as any,
  diff: null as unknown,
  preflight: null as SessionPreflight | null,
  gates: null as SessionGates | null,
  statuses: [] as unknown[],
}));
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
vi.mock('@/data/workbench-sessions', async (actual) => ({
  ...(await actual<object>()),
  useSessionDiff: () => ({ data: mock.diff, error: null, reload: () => {} }),
}));
vi.mock('@/data/session-panel', async (actual) => ({
  ...(await actual<object>()),
  useSessionGates: () => ({ data: mock.gates, error: null, reload: () => {} }),
  useSessionPreflight: () => ({ data: mock.preflight, error: null, reload: () => {} }),
}));
vi.mock('@/data/runtime-status', async (actual) => ({
  ...(await actual<object>()),
  useRuntimeStatus: () => ({ read: { state: 'ready', statuses: mock.statuses } }),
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
import { DEFAULT_SESSION_DISPLAY, setSessionDisplay } from '@/data/session-display';
import { ContextBreakdown } from '@/screens/sessions/ContextBreakdown';
import { SessionCard } from '@/screens/sessions/SessionsScreen';
import { showThreadTurns } from '@/screens/sessions/trace';
import { zh } from './i18n-setup.js';

const listed = (extra: Partial<WorkbenchSession> = {}): WorkbenchSession => ({
  id: 'session-a',
  created_at: '2026-11-03T00:00:00.000Z',
  title: 'Webhook signatures',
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
const session: Session = {
  id: 'session-a',
  revision: 4,
  project_id: 'project-a',
  runtime: 'claude',
  state: 'open',
  turn_count: 2,
  workspace_id: 'workspace-a',
};
const preflight: SessionPreflight = {
  target_branch: 'main',
  source_root: '/repo',
  commit_count: 2,
  files_changed: 3,
  worktree_clean: true,
  source_clean: true,
  conflicts: { state: 'none' },
  gate: { configured_total: 1, last: 'passed' },
  can_merge: true,
};
const passed: SessionGates = {
  configured: true,
  running: false,
  last: {
    commit: 'abcdef1234567890',
    checked_at: 1,
    results: [{ name: 'Unit tests', exit_code: 0, timed_out: false, output_tail: '' }],
  },
};

const tool = (id: string, name: string, extra: object = {}) => ({
  kind: 'tool',
  id,
  name,
  input: {},
  ok: true,
  ...extra,
});
const agent = (id: string, type: string, extra: object = {}) =>
  tool(id, 'Task', {
    input: { subagent_type: type, description: `${type} work`, prompt: '' },
    ...extra,
  });
const turn = (id: string, state: string, items: object[], usage: unknown = null) => ({
  turn: { id, session_id: 'session-a', state },
  at: 1,
  started_at: 1,
  ended_at: null,
  text: '',
  usage,
  end: state === 'running' ? null : { kind: 'turn.completed' },
  items,
});
const usage = {
  context_tokens: 184_000,
  context_window: 400_000,
  input_tokens: 1_200_000,
  output_tokens: 38_000,
  cached_input_tokens: 1_092_000,
};
const step = (title: string, status: string) => ({ content: title, status });
const fullPlan = () => [
  step('Read the raw body', 'completed'),
  step('Compare in constant time', 'completed'),
  step('Reject stale timestamps', 'completed'),
  step('Rotate the signing keys', 'in_progress'),
  step('Migrate the secrets table', 'pending'),
  step('Document the header', 'pending'),
  step('Announce the change', 'pending'),
];
const todoWrite = (id: string, todos: object[], extra: object = {}) =>
  tool(id, 'TodoWrite', { input: { todos }, ...extra });
const fullTurns = () => [
  turn('turn-a', 'completed', [
    tool('r1', 'Read'),
    tool('r2', 'Grep'),
    tool('e1', 'Edit'),
    agent('a1', 'Explore', { started_at: 0, completed_at: 48_000 }),
    agent('a2', 'test-runner', { ok: false, started_at: 0, completed_at: 182_000 }),
    tool('r3', 'Read', { parent: 'a1' }),
  ]),
  turn(
    'turn-b',
    'running',
    [
      tool('b1', 'Bash'),
      tool('b2', 'Bash'),
      tool('w1', 'WebFetch'),
      agent('a3', 'reviewer', { ok: undefined, started_at: 0 }),
      todoWrite('t1', fullPlan()),
    ],
    usage,
  ),
];

let stored: Map<string, string>;
let commands: { type: string; input: unknown; expected_revision: number | null }[];
/** What the bridge answers each query with; null for the rest. */
let replies: Record<string, unknown>;
const card = (row: WorkbenchSession = listed(), onTab = vi.fn()) =>
  mount(() => SessionCard({ sessionId: 'session-a', listed: row, session, onTab }));
const classed = (tree: ReactNode, name: string) =>
  nodes(tree).filter((n) =>
    String(n.props.className ?? '')
      .split(' ')
      .includes(name),
  );
const caps = (tree: ReactNode) => classed(tree, 'ov-cap').map(text);
const cap = {
  plan: zh('sessions.overview.plan'),
  agents: zh('sessions.overview.agents'),
  tools: zh('sessions.overview.tools'),
};
const section = (tree: ReactNode, cap: string) =>
  classed(tree, 'ov-sec').find((s) => classed(s, 'ov-cap').some((c) => text(c) === cap))!;
const title = {
  environment: zh('sessions.overview.environment'),
  context: zh('sessions.overview.context'),
  connectors: zh('sessions.overview.connectors'),
  outputs: zh('sessions.overview.outputs'),
};
/** The overview's named sections, in order. */
const regions = (tree: ReactNode) =>
  nodes(tree)
    .filter((n) => n.type === 'section')
    .map((n) => n.props['aria-label']);
const region = (tree: ReactNode, name: string) =>
  nodes(tree).find((n) => n.type === 'section' && n.props['aria-label'] === name)!;

beforeEach(() => {
  mock.board = {
    board: { sessions: [], session_turns: [], projects: [], workspaces: [] },
    events: [],
    status: { state: 'live' },
    resync: 0,
  };
  mock.preflight = preflight;
  mock.gates = passed;
  mock.statuses = [];
  mock.shell = { openSession: vi.fn() };
  mock.diff = null;
  showThreadTurns({ sessionId: 'session-a', turns: fullTurns() as never });
  stored = new Map();
  commands = [];
  replies = {};
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  });
  vi.stubGlobal('window', {
    pantheon: {
      command: vi.fn(async (command: any) => {
        commands.push(command);
        return { ok: true, value: {} };
      }),
      query: vi.fn(async (method: string) => ({ ok: true, value: replies[method] ?? null })),
    },
    addEventListener() {},
    removeEventListener() {},
  });
});
afterEach(() => {
  unmountAll();
  setSessionDisplay(DEFAULT_SESSION_DISPLAY);
  showThreadTurns(null);
  vi.unstubAllGlobals();
});

describe('session overview', () => {
  it('stacks context, then plan, agents and tools under one header, the merge bar last', () => {
    const h = card();
    expect(h.value!.props['aria-label']).toBe(zh('sessions.overview.title'));
    expect(regions(h.value)).toEqual([title.context]);
    expect(caps(h.value)).toEqual([cap.plan, cap.agents, cap.tools]);
    const all = nodes(h.value);
    expect(all.indexOf(region(h.value, title.context))).toBeLessThan(
      all.indexOf(section(h.value, cap.plan)),
    );
    const sections = (h.value!.props.children as ReactNode[])
      .flat()
      .filter(Boolean) as ReactElement<any>[];
    expect(sections.at(-1)!.props.className).toBe('ss-pf');
    expect(
      nodes(sections.at(-1)).some((n) => (n.type as { name?: string }).name === 'MergeBar'),
    ).toBe(true);
  });

  it('gives each dispatched agent a row with its name, state and time', () => {
    const rows = classed(section(card().value, cap.agents), 'ov-row').slice(1);
    expect(text(classed(section(card().value, cap.agents), 'ov-row')[0])).toContain('3');
    expect(
      rows.map((row) => [
        text(classed(row, 'ov-name')[0]),
        classed(row, 'ov-glyph').at(-1)!.props['aria-label'],
        text(classed(row, 'ov-time')[0]),
      ]),
    ).toEqual([
      [zh('sessions.agentType.explore'), zh('sessions.parts.callOk'), '48.0 秒'],
      [zh('sessions.agentType.test'), zh('sessions.parts.callFailed'), '3 分 2 秒'],
      [zh('sessions.agentType.review'), zh('sessions.parts.callRunning'), ''],
    ]);
  });

  it('shows the context used of the window, its breakdown and the token counts', () => {
    const shown = region(card().value, title.context);
    expect(named(shown, 'ContextBreakdown').props.usage).toEqual(usage);
    const breakdown = mount(() => ContextBreakdown(named(shown, 'ContextBreakdown').props));
    expect(text(breakdown.value)).toContain('已用 46%');
    expect(text(breakdown.value)).toContain('184k / 400k');
    expect(text(shown)).toContain('输入 1.2M');
    expect(text(shown)).toContain('输出 38k');
    expect(text(shown)).toContain('缓存 91%');
  });

  it('sends the same merge command from its merge bar', async () => {
    const h = card();
    const bar = mount(() => {
      const element = named(h.value, 'MergeBar');
      return (element.type as (props: unknown) => ReactNode)(element.props);
    });
    find(bar.value, (n) => n.type === 'button' && n.props.className === 'btn pri').props.onClick();
    await bar.flush();
    const dialog = mount(() => {
      const element = named(bar.value, 'MergeDialog');
      return (element.type as (props: unknown) => ReactNode)(element.props);
    });
    mock.preflight = { ...preflight };
    h.render();
    bar.render();
    dialog.render();
    find(
      dialog.value,
      (n) => n.type === 'button' && text(n) === zh('sessions.panel.mergeDialog.merge'),
    ).props.onClick();
    await dialog.flush();
    expect(commands).toMatchObject([
      { type: 'session.merge', input: { session_id: 'session-a' }, expected_revision: 4 },
    ]);
  });
});
