import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectTrace, SessionTrace, WorkbenchSession } from '@pantheon/protocol';
import { find, nodes, text, mount, unmountAll } from './web-hook-host.js';

const mock = vi.hoisted(() => ({
  sessions: [] as WorkbenchSession[],
  spans: new Map() as ReadonlyMap<string, unknown[]>,
  trace: null as unknown,
}));
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign(
    (selector: any) =>
      selector({
        board: null,
        events: [],
        trace_revision: 0,
        resync: 0,
        status: { state: 'live' },
      }),
    { getState: () => ({ refresh() {} }) },
  ),
}));
vi.mock('@/data/trace', () => ({
  useRunSpans: (_projectId: string | null, ids: readonly string[]) =>
    Object.assign(new Map([...mock.spans].filter(([id]) => ids.includes(id))), {
      failed: new Set(),
      loading: false,
      stale: false,
      readAt: new Map(),
      errors: new Map(),
      reload() {},
    }),
  useProjectTrace: (projectId: string | null) => ({
    data: projectId ? mock.trace : null,
    loading: false,
    stale: false,
    error: null,
    reload() {},
  }),
  useTraceTick: () => 0,
}));
vi.mock('@/data/workbench-sessions', async (actual) => {
  const real = await actual<typeof import('@/data/workbench-sessions')>();
  return {
    ...real,
    useQuery: (...args: Parameters<typeof real.useQuery>) =>
      args[0] === 'project.trace.stats'
        ? { data: null, loading: false, error: null, reload() {} }
        : real.useQuery(...args),
  };
});
vi.mock('@/data/commands', () => ({ runCommand: async () => ({ ok: true, value: null }) }));
vi.mock('@/data/needs-you', async (actual) => ({
  ...(await actual<object>()),
  useNeedsYou: () => ({ items: [], loading: false, error: null, reload() {} }),
}));
vi.mock('@/data/logs', async (actual) => ({
  ...(await actual<object>()),
  useEventHistory: () => ({ events: null, error: null, reload: () => undefined }),
}));
vi.mock('@/store', () => {
  const state = { openSession: () => undefined };
  return {
    useShell: Object.assign((selector: any) => selector(state), {
      getState: () => state,
      setState: () => undefined,
    }),
  };
});
import { CallDetail } from '@/screens/runtime/CallDetail';
import { type RunCall } from '@/screens/runtime/run-tree';
import { rangeFigures } from '@/screens/runtime/run-stats';
import { RunsView } from '@/screens/runtime/RuntimeScreen';
import { zh } from './i18n-setup.js';

type Span = SessionTrace['spans'][number];

const NOW = Date.UTC(2026, 10, 13, 12);

const span = (id: string, extra: Partial<Span> = {}): Span => ({
  id,
  parent: 'turn-a',
  turn: 'turn-a',
  kind: 'tool',
  name: 'Read',
  start: NOW - 30_000,
  end: NOW - 29_000,
  status: 'ok',
  timing: 'daemon',
  ...extra,
});

const turn = (id: string, extra: Partial<Span> = {}) =>
  span(id, { parent: null, turn: id, kind: 'turn', name: id, start: NOW - 60_000, ...extra });

const listed = (extra: Partial<WorkbenchSession> = {}): WorkbenchSession => ({
  id: 'lead-1',
  created_at: new Date(NOW - 60_000).toISOString(),
  title: 'lead',
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: 'workspace-lead-1',
  workspace_kind: 'linked_worktree',
  state: 'running',
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: new Date(NOW).toISOString(),
  changes: null,
  merge: null,
  ...extra,
});

// The first turn reports its own usage, which its model call repeats; the second only its model call's.
const CACHED: Span[] = [
  turn('turn-a', { end: NOW - 40_000, tokens: { input: 100, output: 10, cache_read: 300 } }),
  span('think-a', {
    kind: 'llm',
    name: 'claude-opus',
    tokens: { input: 100, output: 10, cache_read: 300 },
  }),
  turn('turn-b', { start: NOW - 20_000, status: 'running' }),
  span('think-b', {
    kind: 'llm',
    name: 'claude-opus',
    turn: 'turn-b',
    parent: 'turn-b',
    start: NOW - 19_000,
    end: NOW - 18_000,
    tokens: { input: 200, output: 0, cache_read: 400 },
  }),
];

const stats = (extra: Partial<ProjectTrace['stats']> = {}): ProjectTrace['stats'] => ({
  sessions: 1,
  turns: 1,
  llm: 1,
  tool: 2,
  error: 0,
  tokens: { input: 1000, output: 200 },
  active_ms: 0,
  commits: 0,
  ...extra,
});

const trace = (extra: Partial<ProjectTrace['stats']> = {}): ProjectTrace => ({
  epoch: null,
  from: new Date(NOW - 3_600_000).toISOString(),
  to: new Date(NOW).toISOString(),
  indexing: null,
  stats: stats(extra),
  lanes: [],
  buckets: [],
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  mock.sessions = [listed()];
  mock.spans = new Map([['lead-1', CACHED]]);
  mock.trace = trace();
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});

const figures = (tree: unknown) =>
  find(tree as any, (n) => n.props['aria-label'] === zh('runs.page.figures'));

describe('history median and p95', () => {
  const history = () =>
    mount(() =>
      RunsView({ projectId: 'p', sessions: [], view: 'history', range: { from: 0, to: null } }),
    );

  it('shows the tool call median and p95 of the range', () => {
    mock.trace = trace({
      tokens: { input: 250, output: 10, cache_read: 750 },
      tool_duration_p50_ms: 800,
      tool_duration_p95_ms: 21_400,
    });
    expect(rangeFigures(mock.trace as ProjectTrace)).toMatchObject({ median: 800, p95: 21_400 });
    const strip = text(figures(history().value));
    expect(strip).toContain('中位时长0.8 秒');
    expect(strip).toContain('p95 21.4 秒');
    expect(strip).toContain('缓存命中75%');
  });
});

describe('call detail facts', () => {
  const call: RunCall = {
    id: 'c',
    kind: 'tool',
    name: 'Bash',
    status: 'error',
    start: NOW - 21_400,
    end: NOW,
    tokens: 3300,
  };
  const shown = (extra: Partial<Parameters<typeof CallDetail>[0]> = {}) =>
    CallDetail({
      call,
      session: 'lead-1',
      title: 'lead',
      turn: 1,
      projectId: 'p',
      events: false,
      now: NOW,
      onClose: () => undefined,
      ...extra,
    });
  const cells = (tree: unknown) =>
    nodes(tree as any)
      .filter((n) => n.props.className === 'cell')
      .map((cell) => text(cell));

  it('shows the retries, the exit code in the failure colour and the cost of the turn', () => {
    const tree = shown({ span: span('c', { retry_count: 2, exit_code: 1 }), turnCost: 0.42 });
    expect(cells(tree)).toEqual(expect.arrayContaining(['重试2 次', '退出码1', '本轮成本$0.42']));
    const code = (detail: unknown) =>
      [
        find(
          detail as any,
          (n) => n.props.className === 'cell' && text(n).startsWith(zh('runs.detail.exitCode')),
        ).props.children,
      ]
        .flat()
        .at(-1).props.className;
    expect(code(tree)).toBe('cd-v cd-bad');
    expect(code(shown({ span: span('c', { exit_code: 0 }) }))).toBe('cd-v');
  });
});
