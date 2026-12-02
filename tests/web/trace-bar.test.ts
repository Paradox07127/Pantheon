import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import type { ProjectTrace, TraceStats, WorkbenchSession } from '@pantheon/protocol';
import { find, mount, named, nodes, text, unmountAll, type HookHost } from './web-hook-host.js';
const mock = vi.hoisted(() => ({
  trace: null as unknown,
  windows: [] as { from: number; to: number | null; bucketMs: number }[],
}));
vi.mock('@/data/commands', () => ({ runCommand: vi.fn() }));
vi.mock('@/data/logs', async (actual) => ({
  ...(await actual<object>()),
  useEventHistory: () => ({ events: [], error: null, reload() {} }),
}));
vi.mock('@/data/workbench-sessions', async (actual) => ({
  ...(await actual<object>()),
  useSessionList: () => ({ data: null, loading: false, error: null, reload() {} }),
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
    return { data: projectId ? mock.trace : null, loading: false, error: null, reload() {} };
  },
  useProjectHeatmap: () => ({ data: null, loading: false, error: null, reload() {} }),
  useSessionTrace: () => ({ data: null, loading: false, error: null, reload() {} }),
  useTraceTime: () => ({ data: null, loading: true, error: null, reload() {} }),
  useTurnSteps: () => ({ data: null, loading: false, error: null, reload() {} }),
}));
import { TraceScreen } from '@/screens/trace/TraceScreen';
import { useShell } from '@/store';
import { zh } from './i18n-setup.js';

const MIN = 60_000;
const NOW = new Date(2026, 2, 8, 14, 20).getTime();
const MIDNIGHT = new Date(2026, 2, 8).getTime();
const LANE = 'session-a';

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

const projectTrace = (from: number): ProjectTrace => ({
  epoch: null,
  from: new Date(from).toISOString(),
  to: new Date(NOW).toISOString(),
  indexing: null,
  stats: zero,
  lanes: [
    {
      lane: {
        key: LANE,
        source: 'pantheon',
        runtime: 'claude',
        session_id: LANE,
        native_id: 'native-a',
        title: 'fix the refund',
        cwd: '/repo',
      },
      stats: zero,
      turns: [{ id: 'turn-a', start: NOW - 80 * MIN, end: null, status: 'running', segments: [] }],
    },
  ],
  buckets: [],
});

type KeyListener = (e: Record<string, unknown>) => void;
const keyListeners = new Set<KeyListener>();
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  mock.trace = projectTrace(MIDNIGHT);
  mock.windows = [];
  useShell.setState({ traceTab: 'timeline', runsView: 'now', runsSession: null });
  keyListeners.clear();
  vi.stubGlobal('document', { activeElement: null, body: {} });
  vi.stubGlobal('window', {
    addEventListener: (type: string, fn: KeyListener) => type === 'keydown' && keyListeners.add(fn),
    removeEventListener: (_type: string, fn: KeyListener) => keyListeners.delete(fn),
  });
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const session = (id: string, state: WorkbenchSession['state']) =>
  ({ id, title: id, state }) as WorkbenchSession;

function screen(sessions: WorkbenchSession[] = []) {
  const el = TraceScreen({ projectId: 'project-a', sessions }) as ReactElement<any>;
  return mount(() => (el.type as (props: unknown) => ReactElement)(el.props));
}

const group = (tree: unknown, label: string) =>
  nodes(tree as ReactElement).find((n) => n.props['aria-label'] === label);
const options = (tree: unknown, label: string) =>
  [group(tree, label)!.props.children].flat().map((n) => [n.props.value, text(n.props.children)]);
const pick = (h: HookHost<any>, label: string, value: string) => {
  group(h.value, label)!.props.onValueChange(value);
  h.render();
};
const lastWindow = () => mock.windows.at(-1)!;

describe('trace bar on the runs tab', () => {
  it('switches between the now and history views and counts the sessions running now', () => {
    useShell.setState({ traceTab: 'runs' });
    const h = screen([
      session('a', 'running'),
      session('b', 'waiting'),
      session('c', 'idle'),
      session('d', 'merged'),
    ]);
    const views = group(h.value, zh('trace.bar.view'))!;
    expect(views.props.value).toBe('now');
    const now = find(views.props.children, (n) => n.props.value === 'now');
    expect(now.props['aria-label']).toBe('现在，2 个会话在跑');
    expect(text(now.props.children)).toBe('现在2');
    expect(options(h.value, zh('trace.bar.view'))).toEqual([
      ['now', '现在2'],
      ['history', zh('trace.bar.history')],
    ]);
    pick(h, zh('trace.bar.view'), 'history');
    expect(useShell.getState().runsView).toBe('history');
    expect(named(h.value, 'RunsView').props.view).toBe('history');
  });
  it("hands the runs the session the shell asks for and shows a call's moment in the timeline", () => {
    useShell.getState().showRuns(LANE);
    expect(useShell.getState()).toMatchObject({
      screen: 'trace',
      traceTab: 'runs',
      runsSession: LANE,
    });
    const h = screen();
    const runs = named(h.value, 'RunsView');
    expect(runs.props.sessionId).toBe(LANE);
    runs.props.onShowInTimeline({ lane_key: LANE, turn_id: 'turn-a', at: NOW - 70 * MIN });
    h.render();
    expect(useShell.getState().traceTab).toBe('timeline');
    const lanes = named(h.value, 'Lanes');
    expect(lanes.props.focus).toBe(`${LANE}/turn-a`);
    expect(lanes.props.open.has(LANE)).toBe(true);
    expect(lanes.props.expanded).toBe(`${LANE}/turn-a`);
    expect(lastWindow().from).toBe(MIDNIGHT);
  });
});
