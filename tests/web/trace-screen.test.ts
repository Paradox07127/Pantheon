import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import type { ProjectHeatmap, ProjectTrace, SessionTrace, TraceStats } from '@pantheon/protocol';
import { HookHost, find, mount, named, nodes, text, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({
  trace: null as unknown,
  heat: null as unknown,
  heatDays: [] as string[],
  spans: [] as unknown[],
  windows: [] as { from: number; to: number | null; bucketMs: number }[],
  loadingFrom: null as number | null,
  traceRead: {} as { stale?: boolean; refreshing?: boolean },
  heatRead: {} as { stale?: boolean; refreshing?: boolean },
  reloadTrace: null as unknown as () => void,
  reloadHeat: null as unknown as () => void,
  heatError: null as string | null,
  stepsError: null as string | null,
  reloadSteps: null as unknown as () => void,
  command: vi.fn(),
  events: null as unknown[] | null,
  sessions: null as unknown[] | null,
}));
vi.mock('@/data/commands', () => ({ runCommand: mock.command }));
vi.mock('@/data/logs', async (actual) => ({
  ...(await actual<object>()),
  useEventHistory: () => ({ events: mock.events, error: null, reload() {} }),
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
  useProjectTimeline: (() => {
    const read = {
      data: { from: '', to: '', sessions: [] },
      loading: false,
      error: null,
      reload() {},
    };
    return () => read;
  })(),
  useProjectTrace: (projectId: string | null, window: (typeof mock.windows)[number]) => {
    mock.windows.push(window);
    const loading = window.from === mock.loadingFrom;
    return {
      data: projectId && !loading ? mock.trace : null,
      loading,
      error: null,
      reload: mock.reloadTrace,
      ...mock.traceRead,
    };
  },
  useProjectHeatmap: (projectId: string | null, days: string) => {
    mock.heatDays.push(days);
    return {
      data: projectId ? mock.heat : null,
      loading: false,
      error: mock.heatError,
      reload: mock.reloadHeat,
      ...mock.heatRead,
    };
  },
  useSessionTrace: (projectId: string | null, laneKey: string | null) => ({
    data: projectId && laneKey ? { lane: { title: 'codex session' }, spans: mock.spans } : null,
    loading: false,
    error: null,
    reload() {},
  }),
  useTraceTime: () => ({ data: null, loading: true, error: null, reload() {} }),
  useTurnSteps: (_projectId: string | null, laneKey: string | null) => ({
    data: null,
    loading: false,
    error: laneKey ? mock.stepsError : null,
    reload: mock.reloadSteps,
  }),
}));
import { TraceScreen } from '@/screens/trace/TraceScreen';

import { useShell } from '@/store';
import { zh } from './i18n-setup.js';

const MIN = 60_000;
const NOW = new Date(2026, 2, 8, 14, 20).getTime();
const LANE = 'native:codex:abc';

const zero: TraceStats = {
  sessions: 1,
  turns: 1,
  llm: 0,
  tool: 0,
  error: 0,
  tokens: { input: 0, output: 0 },
  active_ms: 0,
  commits: 0,
};

const projectTrace = (): ProjectTrace => ({
  epoch: null,
  from: new Date(2026, 2, 2).toISOString(),
  to: new Date(NOW).toISOString(),
  indexing: null,
  stats: zero,
  lanes: [
    {
      lane: {
        key: LANE,
        source: 'external',
        runtime: 'codex',
        native_id: 'abc',
        title: 'codex session',
        cwd: '/repo',
      },
      stats: zero,
      turns: [{ id: 'turn-a', start: NOW - 5 * MIN, end: null, status: 'running', segments: [] }],
    },
  ],
  buckets: [],
});

const commit = (sha: string, at: number, laneKey: string | null) => ({
  sha,
  at,
  day: '2026-03-08',
  lane_key: laneKey,
  via: null,
  added: 1,
  removed: 0,
  subject: `subject of ${sha}`,
});

const heatmap = (): ProjectHeatmap => ({
  days: ['2026-03-08'],
  lanes: [
    {
      key: LANE,
      title: 'codex session',
      cells: [{ day: '2026-03-08', llm: 1, tool: 0, error: 0, tokens: 0, commits: 1 }],
    },
  ],
  hours: [{ day: '2026-03-08', calls: Array(24).fill(0), errors: Array(24).fill(0) }],
  commits: [
    commit('a1b2c3d', NOW - 10 * MIN, LANE),
    commit('e4f5a6b', NOW - 30 * MIN, null),
    commit('c7d8e9f', new Date(2026, 1, 1).getTime(), LANE),
  ],
  merges: [],
});

/** An element focus can move to. */
class FakeElement {
  isConnected = true;
  focus = vi.fn();
}

const keyListeners = new Set<(e: { key: string; defaultPrevented: boolean }) => void>();
const doc = { activeElement: null as unknown, body: new FakeElement() };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  mock.trace = projectTrace();
  mock.heat = heatmap();
  mock.heatDays = [];
  mock.spans = [
    {
      id: 'turn-a',
      parent: null,
      turn: 'turn-a',
      kind: 'turn',
      name: 'turn',
      start: NOW - 5 * MIN,
      end: null,
      status: 'running',
      timing: 'native',
    },
  ] satisfies Partial<SessionTrace['spans'][number]>[];
  mock.windows = [];
  mock.loadingFrom = null;
  mock.traceRead = {};
  mock.heatRead = {};
  mock.reloadTrace = vi.fn();
  mock.reloadHeat = vi.fn();
  mock.heatError = null;
  mock.stepsError = null;
  mock.reloadSteps = vi.fn();
  mock.events = null;
  mock.sessions = null;
  useShell.setState({ traceTab: 'timeline' });
  keyListeners.clear();
  doc.activeElement = null;
  vi.stubGlobal('HTMLElement', FakeElement);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', {
    addEventListener: (type: string, fn: never) => type === 'keydown' && keyListeners.add(fn),
    removeEventListener: (_type: string, fn: never) => keyListeners.delete(fn),
  });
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

/** The component a lane row element renders, unwrapped from memo. */
const rowComponent = (n: ReactElement<any>) => {
  const type = (typeof n.type === 'function' ? n.type : (n.type as { type?: unknown })?.type) as
    ((props: unknown) => ReactElement) | undefined;
  return typeof type === 'function' && type.name === 'Row' ? type : undefined;
};
const rowElement = (tree: unknown, key?: string) =>
  find(
    tree as ReactElement,
    (n) => !!rowComponent(n) && (key === undefined || n.props.row.key === key),
  );
const renderRow = (el: ReactElement<any>) => rowComponent(el)!(el.props);

const labelOf = (tree: unknown, head: string) =>
  nodes(tree as ReactElement)
    .map((n) => n.props['aria-label'])
    .find((label) => typeof label === 'string' && label.startsWith(`${head} `));

describe('trace screen read failures', () => {
  it("shows a failed read of a turn's steps with a retry", () => {
    mock.stepsError = 'steps read failed';
    const h = screen();
    named(h.value, 'Lanes').props.onSteps(LANE, 'turn-a');
    h.render();
    const failure = named(h.value, 'LoadError');
    expect(failure.props.message).toBe('steps read failed');
    expect(failure.props.onRetry).toBe(mock.reloadSteps);
  });
});

describe('trace screen continue in Pantheon', () => {
  const sessionRow = (h: HookHost<any>) => renderRow(rowElement(child(h.value, 'Lanes').value));
  const continueButton = (tree: unknown) =>
    nodes(tree as ReactElement).find(
      (n) => n.type === 'button' && n.props.children === zh('trace.row.adopt'),
    );

  beforeEach(() => mock.command.mockReset());

  it('offers an external session to continue in Pantheon and opens the adopted session', async () => {
    const openSession = vi.fn();
    useShell.setState({ openSession });
    mock.command.mockResolvedValue({ ok: true, value: { id: 'session-adopted' } });
    const h = screen();
    continueButton(sessionRow(h))!.props.onClick();
    await h.flush();
    expect(mock.command).toHaveBeenCalledWith(
      'session.adopt',
      { project_id: 'project-a', runtime: 'codex', native_session_id: 'abc' },
      null,
    );
    expect(openSession).toHaveBeenCalledWith('session-adopted');
  });
});

const tabTo = (h: HookHost<any>, tab: string) => {
  find(h.value, (n) => n.props.className === 'tb-pg').props.onValueChange(tab);
  h.render();
};
const has = (tree: unknown, name: string) =>
  nodes(tree as ReactElement).some((n) => typeof n.type === 'function' && n.type.name === name);

let sequence = 0;
const daemonEvent = (kind: string, at: number, payload: object = {}, aggregate = 'session-a') => ({
  event_id: `event-${++sequence}`,
  kind,
  aggregate_id: aggregate,
  aggregate_revision: 1,
  project_id: 'project-a',
  sequence,
  created_at: at,
  causation_id: '',
  payload,
});
const gateFailed = (at: number) =>
  daemonEvent('session.gate_checked', at, { results: [{ name: 'test', exit_code: 1 }] });
const asked = (at: number) =>
  daemonEvent('agent.permission.requested', at, { request_id: `r${at}`, tool: 'Bash' });

describe('trace screen tabs', () => {
  const tabs = (tree: unknown) =>
    nodes(tree as ReactElement)
      .filter((n) => n.props.className === 'tb-tab')
      .map((n) => [n.props.value, n.props.children]);
  const button = (tree: unknown, label: string) =>
    nodes(tree as ReactElement).find((n) => n.type === 'button' && n.props['aria-label'] === label);
  const backButton = (tree: unknown) =>
    nodes(tree as ReactElement).find(
      (n) => n.type === 'button' && text(n) === zh('trace.replay.back'),
    );

  it('names the timeline, runs, activity, diagnose, approved-for-you and workflow tabs in that order', () => {
    expect(tabs(screen().value)).toEqual([
      ['timeline', zh('trace.tab.timeline')],
      ['runs', zh('trace.tab.runs')],
      ['activity', zh('trace.tab.activity')],
      ['diagnose', zh('trace.tab.diagnose')],
      ['approved', zh('trace.tab.approved')],
      ['workflow', zh('trace.tab.workflow')],
    ]);
  });

  it("shows the project's workflow path on the workflow tab, and the empty state without a project", () => {
    const h = screen();
    tabTo(h, 'workflow');
    expect(useShell.getState().traceTab).toBe('workflow');
    expect(named(h.value, 'WorkflowPath').props.projectId).toBe('project-a');
    expect(has(h.value, 'Lanes')).toBe(false);
    const el = TraceScreen({ projectId: null, sessions: null }) as ReactElement<any>;
    const none = mount(() => (el.type as (props: unknown) => ReactElement)(el.props));
    expect(has(none.value, 'WorkflowPath')).toBe(false);
    expect(has(none.value, 'Skeleton')).toBe(true);
  });

  it('mounts the runs content with the listed sessions on the runs tab', () => {
    useShell.setState({ traceTab: 'runs' });
    const sessions = [{ id: 'session-a' }];
    const el = TraceScreen({ projectId: 'project-a', sessions } as never) as ReactElement<any>;
    const h = mount(() => (el.type as (props: unknown) => ReactElement)(el.props));
    expect(named(h.value, 'RunsView').props).toMatchObject({ projectId: 'project-a', sessions });
    expect(has(h.value, 'Lanes')).toBe(false);
  });

  it('replays a session from its row in the timeline and goes back to the timeline', () => {
    mock.events = [];
    const h = screen();
    expect(has(child(h.value, 'Lanes').value, 'Replayer')).toBe(true);
    expect(backButton(h.value)).toBeUndefined();
    const row = renderRow(rowElement(child(h.value, 'Lanes').value));
    button(row, zh('trace.row.replay'))!.props.onClick();
    h.render();
    expect(useShell.getState().traceTab).toBe('timeline');
    expect(named(h.value, 'StepReplay').props.sessionId).toBe(LANE);
    expect(has(h.value, 'Lanes')).toBe(false);
    expect(has(h.value, 'EventTable')).toBe(false);
    expect(nodes(h.value).some((n) => n.props['aria-label'] === zh('trace.view'))).toBe(false);

    backButton(h.value)!.props.onClick();
    h.render();
    expect(has(h.value, 'StepReplay')).toBe(false);
    expect(has(h.value, 'EventTable')).toBe(true);
    expect(backButton(h.value)).toBeUndefined();
  });
});

describe('trace screen number row', () => {
  it('counts calls and the gate failures of the window, and leaves the failures out until the events are read', () => {
    const t = projectTrace();
    t.stats = { ...zero, llm: 3, tool: 4 };
    mock.trace = t;
    expect(labelOf(screen().value, '调用')).toBe('调用 7');
    expect(labelOf(screen().value, '门禁失败')).toBeUndefined();
    mock.events = [gateFailed(NOW - 10 * MIN), gateFailed(new Date(2026, 1, 1).getTime())];
    expect(labelOf(screen().value, '门禁失败')).toBe('门禁失败 1');
  });

  it.each<[string, TraceStats['tokens'], number | undefined, string, string]>([
    [
      'marks the tokens missing while no turn of the window reported usage',
      { input: 0, output: 0 },
      2,
      '—',
      'tokens 2 个回合没上报用量',
    ],
    [
      'writes the known tokens with a plus while some turns reported none',
      { input: 1500, output: 500 },
      1,
      '2k+',
      'tokens 2k，另有 1 个回合没上报用量',
    ],
    [
      'writes the tokens as they are while every turn reported usage',
      { input: 1500, output: 500 },
      undefined,
      '2k',
      'tokens 2k',
    ],
  ])('%s', (_name, tokens, unreported, shown, label) => {
    const t = projectTrace();
    t.stats = {
      ...zero,
      tokens,
      ...(unreported === undefined ? {} : { turns_without_usage: unreported }),
    };
    mock.trace = t;
    const h = screen();
    expect(labelOf(h.value, 'tokens')).toBe(label);
    expect(text(find(h.value, (n) => n.props['aria-label'] === label))).toBe(`tokens${shown}`);
  });
});

describe('trace screen event table', () => {
  it('lists the events of the window, newest first, and leaves out a kind turned off', () => {
    mock.events = [asked(NOW - 30 * MIN), gateFailed(NOW - 20 * MIN)];
    const h = screen();
    const rows = () => named(h.value, 'EventTable').props.rows.map((r: { what: string }) => r.what);
    expect(rows()).toEqual(['gate_failed', 'asked']);
    const items = nodes(h.value).filter((n) => typeof n.props.onCheckedChange === 'function');
    expect(items.map((n) => n.props.checked)).toEqual([true, true]);
    items[1]!.props.onCheckedChange(false);
    h.render();
    expect(rows()).toEqual(['asked']);
  });
});
