import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import type {
  ProjectTimeline,
  ProjectTrace,
  TraceStats,
  WorkbenchSession,
} from '@pantheon/protocol';
import { find, mount, named, nodes, text, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({
  trace: null as unknown,
  timeline: null as unknown,
  time: null as unknown,
  events: null as unknown[] | null,
  sessions: null as unknown[] | null,
  collab: null as unknown,
  spans: [] as unknown[],
}));
vi.mock('@/data/commands', () => ({ runCommand: vi.fn() }));
vi.mock('@/data/logs', async (actual) => ({
  ...(await actual<object>()),
  useEventHistory: (options: { keep: (event: unknown) => boolean }) => ({
    events: mock.events && mock.events.filter((event) => options.keep(event)),
    error: null,
    reload() {},
  }),
}));
vi.mock('@/data/workbench-sessions', async (actual) => ({
  ...(await actual<object>()),
  useSessionList: () => ({ data: mock.sessions, loading: false, error: null, reload() {} }),
}));
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
vi.mock('@/data/trace', async (actual) => ({
  ...(await actual<object>()),
  useProjectTrace: (projectId: string | null) => ({
    data: projectId ? mock.trace : null,
    loading: false,
    error: null,
    reload() {},
  }),
  useProjectTimeline: (projectId: string | null) => ({
    data: projectId ? mock.timeline : null,
    loading: mock.timeline === null,
    error: null,
    reload() {},
  }),
  useProjectHeatmap: () => ({ data: null, loading: false, error: null, reload() {} }),
  useProjectCollab: (projectId: string | null) => ({
    data: projectId ? mock.collab : null,
    loading: false,
    error: null,
    reload() {},
  }),
  useSessionTrace: (projectId: string | null, laneKey: string | null) => ({
    data: projectId && laneKey ? { lane: { title: laneKey }, spans: mock.spans } : null,
    loading: false,
    error: null,
    reload() {},
  }),
  useTraceTime: (projectId: string | null) => ({
    data: projectId ? mock.time : null,
    loading: false,
    error: null,
    reload() {},
  }),
  useTurnSteps: () => ({ data: null, loading: false, error: null, reload() {} }),
}));
import { TraceScreen } from '@/screens/trace/TraceScreen';

import { ROW_HEIGHT } from '@/screens/trace/model';
import { useShell } from '@/store';

const MIN = 60_000;
const NOW = new Date(2026, 2, 8, 14, 20).getTime();
const FROM = NOW - 60 * MIN;
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * MIN).toISOString();

const zero: TraceStats = {
  sessions: 2,
  turns: 2,
  llm: 0,
  tool: 0,
  error: 0,
  tokens: { input: 0, output: 0 },
  active_ms: 0,
  commits: 0,
};

const lane = (key: string, title: string, turnStart: number, turnEnd: number | null) => ({
  lane: {
    key,
    source: 'pantheon' as const,
    runtime: 'claude' as const,
    session_id: key,
    native_id: `native-${key}`,
    title,
    cwd: '/repo',
  },
  stats: { ...zero, sessions: 1, turns: 1 },
  turns: [
    {
      id: `turn-${key}`,
      start: turnStart,
      end: turnEnd,
      status: turnEnd === null ? ('running' as const) : ('ok' as const),
      segments: [],
    },
  ],
});

const projectTrace = (): ProjectTrace => ({
  epoch: null,
  from: new Date(FROM).toISOString(),
  to: new Date(NOW).toISOString(),
  indexing: null,
  stats: zero,
  lanes: [
    lane('session-a', 'refund api', NOW - 50 * MIN, null),
    lane('session-b', 'refund list', NOW - 40 * MIN, NOW - 35 * MIN),
  ],
  buckets: [],
});

const projectTimeline = (): ProjectTimeline => ({
  from: new Date(FROM).toISOString(),
  to: new Date(NOW).toISOString(),
  sessions: [
    {
      session_id: 'session-a',
      title: 'refund api',
      runtime: 'claude',
      intervals: [
        { state: 'queued', from: at(90), to: at(50) },
        { state: 'running', from: at(50), to: at(30) },
        { state: 'waiting', from: at(30), to: at(20) },
        { state: 'running', from: at(20), to: at(10) },
        { state: 'waiting', from: at(10), to: null },
      ],
    },
    {
      session_id: 'session-b',
      title: 'refund list',
      runtime: 'claude',
      intervals: [
        { state: 'running', from: at(40), to: at(35) },
        { state: 'ready', from: at(35), to: at(15) },
        { state: 'merging', from: at(15), to: at(14) },
        { state: 'merged', from: at(14), to: at(14) },
      ],
    },
    {
      session_id: 'session-old',
      title: 'old work',
      runtime: 'codex',
      intervals: [{ state: 'waiting', from: at(120), to: at(70) }],
    },
  ],
});

const session = (id: string, state: WorkbenchSession['state']) =>
  ({ id, title: id, state }) as WorkbenchSession;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  mock.trace = projectTrace();
  mock.timeline = projectTimeline();
  mock.time = { by_lane: { 'session-a': { wall_ms: 42 * MIN } } };
  mock.events = [];
  mock.sessions = [session('session-a', 'waiting'), session('session-b', 'merged')];
  mock.collab = { subagents: [], model_changes: [] };
  mock.spans = [];
  useShell.setState({ traceTab: 'timeline' });
  vi.stubGlobal('document', { activeElement: null, body: {} });
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function screen() {
  const el = TraceScreen({ projectId: 'project-a', sessions: null }) as ReactElement<any>;
  return mount(() => (el.type as (props: unknown) => ReactElement)(el.props));
}

/** Renders a child component element of a rendered tree with its current props. */
function child(tree: unknown, name: string) {
  const el = named(tree as ReactElement, name);
  return mount(() => (el.type as (props: unknown) => ReactElement)(el.props));
}

const rowComponent = (n: ReactElement<any>) => {
  const type = (typeof n.type === 'function' ? n.type : (n.type as { type?: unknown })?.type) as
    ((props: unknown) => ReactElement) | undefined;
  return typeof type === 'function' && type.name === 'Row' ? type : undefined;
};
const sessionRow = (key: string) => {
  const lanes = child(screen().value, 'Lanes').value;
  const el = find(lanes, (n) => !!rowComponent(n) && n.props.row.key === key);
  return rowComponent(el)!(el.props);
};
const track = (row: ReactElement) => {
  const el = named(row, 'Track');
  return (el.type as (props: unknown) => ReactElement)(el.props);
};

describe('trace timeline lanes by session state', () => {
  it("draws a Pantheon session's lane as its state intervals, cut to the window", () => {
    const segs = nodes(track(sessionRow('session-a'))).filter(
      (n) => n.props.className === 'trc-seg',
    );
    expect(segs.map((n) => n.props['data-state'])).toEqual(['queue', 'run', 'wait', 'run', 'wait']);
    expect(parseFloat(segs[0]!.props.style.left)).toBeCloseTo(0);
    expect(parseFloat(segs[0]!.props.style.width)).toBeCloseTo(100 / 6);
    expect(parseFloat(segs[4]!.props.style.width)).toBeCloseTo(100 / 6);
  });
});

const rowOf = (tree: unknown, key: string) => {
  const lanes = child(tree, 'Lanes').value;
  const el = find(lanes, (n) => !!rowComponent(n) && n.props.row.key === key);
  return rowComponent(el)!(el.props);
};
const nowText = (row: ReactElement) => text(find(row, (n) => n.props.className === 'trc-now'));

describe('trace timeline lanes under replay', () => {
  beforeEach(() => {
    const turn = (mock.trace as ProjectTrace).lanes[0]!.turns[0]!;
    turn.segments = [
      { from: NOW - 50 * MIN, to: NOW - 30 * MIN, kind: 'llm' },
      { from: NOW - 30 * MIN, to: NOW - 20 * MIN, kind: 'tool' },
    ];
  });

  it('forks a subagent row from its session row with its name, bar and connector', () => {
    mock.collab = {
      ...(mock.collab as object),
      subagents: [
        {
          session_id: 'session-a',
          span_id: 'agent-1',
          name: 'explore refunds',
          start: NOW - 45 * MIN,
          duration_ms: 5 * MIN,
          status: 'ok',
        },
      ],
    };
    const h = screen();
    const row = rowOf(h.value, 'session-a/subagent:agent-1');
    expect(text(row)).toContain('explore refunds');
    const bar = find(row, (n) => n.props['data-kind'] === 'subagent');
    expect(parseFloat(bar.props.style.left)).toBeCloseTo(25);
    expect(parseFloat(bar.props.style.width)).toBeCloseTo(100 / 12);
    const fork = find(row, (n) => n.props.className === 'trc-fork');
    expect(parseFloat(fork.props.style.left)).toBeCloseTo(25);
    expect(fork.props.style.height).toBe(ROW_HEIGHT);
    named(h.value, 'Lanes').props.onReplayAt(NOW - 43 * MIN);
    h.render();
    expect(nowText(rowOf(h.value, 'session-a/subagent:agent-1'))).toBe('explore refunds');
  });
});

describe('the subagent read', () => {
  it("asks for the project's subagents over the trace window", async () => {
    const query = vi.fn(async () => ({ ok: true, value: mock.collab }));
    vi.stubGlobal('window', {
      pantheon: { query },
      addEventListener() {},
      removeEventListener() {},
    });
    const { useProjectCollab } =
      await vi.importActual<typeof import('@/data/trace')>('@/data/trace');
    const h = mount(() => useProjectCollab('project-a', { from: FROM, to: NOW }));
    await h.flush();
    expect(query).toHaveBeenCalledWith('project.collab', {
      project_id: 'project-a',
      since: String(FROM),
      until: String(NOW),
    });
    expect(h.value.data).toEqual(mock.collab);
  });
});
