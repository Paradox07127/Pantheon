import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import type { ProjectTimeline, ProjectTrace, TraceStats } from '@pantheon/protocol';
import { mount as mountBody, named, text, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({
  trace: null as unknown,
  timeline: null as unknown,
  events: null as unknown[] | null,
}));
vi.mock('@/data/commands', () => ({ runCommand: vi.fn() }));
vi.mock('@/data/logs', async (actual) => ({
  ...(await actual<object>()),
  useEventHistory: () => ({ events: mock.events, error: null, reload() {} }),
}));
vi.mock('@/data/workbench-sessions', async (actual) => ({
  ...(await actual<object>()),
  useSessionList: () => ({ data: [], loading: false, error: null, reload() {} }),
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
    loading: false,
    error: null,
    reload() {},
  }),
  useProjectHeatmap: () => ({ data: null, loading: false, error: null, reload() {} }),
  useSessionTrace: () => ({ data: null, loading: false, error: null, reload() {} }),
  useTraceTime: () => ({ data: null, loading: false, error: null, reload() {} }),
  useTurnSteps: () => ({ data: null, loading: false, error: null, reload() {} }),
}));
import { LaneOverlay } from '@/screens/trace/LaneOverlay';
import { TraceScreen } from '@/screens/trace/TraceScreen';
import { traceEvents, type TraceEvent, type TraceRow } from '@/screens/trace/model';
import { useShell } from '@/store';
import './i18n-setup.js';

const MIN = 60_000;
const NOW = new Date(2026, 2, 8, 14, 20, 0).getTime();
const FROM = NOW - 60 * MIN;
const VIEW = { from: FROM, to: NOW };
const axis = { position: (at: number) => (at - FROM) / (NOW - FROM) };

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

const laneView = (key: string, title: string): ProjectTrace['lanes'][number] => ({
  lane: {
    key,
    source: 'pantheon',
    runtime: 'claude',
    session_id: key,
    native_id: `native-${key}`,
    title,
    cwd: '/repo',
  },
  stats: zero,
  turns: [
    {
      id: `turn-${key}`,
      start: NOW - 40 * MIN,
      end: NOW - 20 * MIN,
      status: 'ok',
      tokens: { input: 1200, output: 300 },
      cost_usd: 0.42,
      segments: [],
    },
  ],
});
const sessionRow = (key: string, title: string): TraceRow => ({
  kind: 'session',
  key,
  lane: laneView(key, title),
  stats: zero,
});

let sequence = 0;
const daemonEvent = (kind: string, at: number, sessionId: string, payload: object) => ({
  event_id: `event-${++sequence}`,
  kind,
  aggregate_id: sessionId,
  aggregate_revision: 1,
  project_id: 'project-a',
  sequence,
  created_at: at,
  causation_id: '',
  payload,
});
const gate = (at: number, sessionId: string, exit: number, durations: number[] = []) =>
  daemonEvent('session.gate_checked', at, sessionId, {
    results: durations.length
      ? durations.map((ms, i) => ({ name: `check-${i}`, exit_code: exit, duration_ms: ms }))
      : [{ name: 'test', exit_code: exit }],
  });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubGlobal('document', { activeElement: null, body: {} });
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const mount = <P>(component: (props: P) => ReactElement | null, props: P) =>
  mountBody(() => component(props));

/** The text of a function component element rendered with its props. */
const shownText = (el: ReactElement<any>) =>
  text((el.type as (props: unknown) => ReactElement)(el.props));
describe('trace lane overlay', () => {
  const rows = [sessionRow('session-a', 'refund api'), sessionRow('session-b', 'refund list')];

  it("opens a hover card with the event, its session, its moment and its turn's tokens and cost", () => {
    const events = traceEvents([gate(NOW - 15 * MIN - 7_000, 'session-a', 1) as never]);
    const h = mount(LaneOverlay, { rows, first: 0, count: 2, axis, view: VIEW, events, now: NOW });
    const card = named(h.value, 'EventCard');
    const shown = shownText(card);
    expect(shown).toContain('门禁失败：test');
    expect(shown).toContain('refund api');
    expect(shown).toContain('14:04:53');
    expect(shown).toContain('2k');
    expect(shown).toContain('$0.42');
  });
});

describe('trace screen overlay mount', () => {
  const projectTrace = (): ProjectTrace => ({
    epoch: null,
    from: new Date(FROM).toISOString(),
    to: new Date(NOW).toISOString(),
    indexing: null,
    stats: zero,
    lanes: [laneView('session-a', 'refund api')],
    buckets: [],
  });
  const timeline = (): ProjectTimeline => ({
    from: new Date(FROM).toISOString(),
    to: new Date(NOW).toISOString(),
    sessions: [
      {
        session_id: 'session-a',
        title: 'refund api',
        runtime: 'claude',
        intervals: [{ state: 'running', from: new Date(FROM).toISOString(), to: null }],
      },
    ],
  });

  it("lays the window's events over the lanes, with the legend under them and the table below", () => {
    mock.trace = projectTrace();
    mock.timeline = timeline();
    mock.events = [gate(NOW - 10 * MIN, 'session-a', 1)];
    useShell.setState({ traceTab: 'timeline' });
    const el = TraceScreen({ projectId: 'project-a', sessions: null }) as ReactElement<any>;
    const h = mount(el.type as (props: unknown) => ReactElement, el.props);
    const lanesEl = named(h.value, 'Lanes');
    const lanes = mount(lanesEl.type as (props: unknown) => ReactElement, lanesEl.props).value;
    const overlay = named(lanes, 'LaneOverlay');
    expect(overlay.props.events.map((e: TraceEvent) => e.what)).toEqual(['gate_failed']);
    expect(() => named(lanes, 'LaneLegend')).not.toThrow();
    expect(named(h.value, 'EventTable').props.history).toBe(mock.events);
  });
});
