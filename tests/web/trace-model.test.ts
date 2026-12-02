import type { TraceSpan } from '@pantheon/domain';
import { describe, expect, it } from 'vitest';
import type { ProjectHeatmap, ProjectTrace, TraceStats } from '@pantheon/protocol';
import type { DaemonEvent } from '@/data/sync';
import {
  firstError,
  heatCells,
  laneStats,
  stepRows,
  traceEvents,
  traceRows,
  zoomWindow,
  type HeatCommit,
  type TraceLaneView,
  type TraceTurn,
  type TraceWindow,
} from '@/screens/trace/model';

const MIN = 60_000;

const stats: TraceStats = {
  sessions: 1,
  turns: 0,
  llm: 0,
  tool: 0,
  error: 0,
  tokens: { input: 0, output: 0 },
  active_ms: 0,
  commits: 0,
};

const turn = (id: string, start: number, end: number | null, extra: Partial<TraceTurn> = {}) =>
  ({ id, start, end, status: 'ok', segments: [], ...extra }) as TraceTurn;

const lane = (key: string, turns: TraceTurn[]): TraceLaneView => ({
  lane: {
    key,
    source: key.startsWith('native:') ? 'external' : 'pantheon',
    runtime: 'claude',
    native_id: key,
    title: `title of ${key}`,
    cwd: '/repo',
  },
  stats: { ...stats, turns: turns.length },
  turns,
});

const trace = (lanes: TraceLaneView[]): ProjectTrace => ({
  epoch: null,
  from: new Date(0).toISOString(),
  to: new Date(60 * MIN).toISOString(),
  indexing: null,
  stats,
  lanes,
  buckets: [],
});

describe('traceRows', () => {
  it('lists the lanes in order with the open lane followed by its turns', () => {
    const t = trace([
      lane('session-main', [turn('turn-a', 0, MIN), turn('turn-b', 2 * MIN, 3 * MIN)]),
      lane('native:claude:abc', [turn('turn-c', 0, MIN)]),
    ]);
    const rows = traceRows(t, new Set(['session-main']));
    expect(rows.map((r) => [r.kind, r.key])).toEqual([
      ['session', 'session-main'],
      ['turn', 'session-main/turn-a'],
      ['turn', 'session-main/turn-b'],
      ['session', 'native:claude:abc'],
    ]);
    expect(rows[0]).toMatchObject({ kind: 'session', stats: { turns: 2 } });
  });
});

describe('firstError', () => {
  it('takes the error turn that starts first across lanes', () => {
    const t = trace([
      lane('session-main', [
        turn('turn-a', 0, MIN),
        turn('turn-b', 9 * MIN, null, { status: 'error' }),
      ]),
      lane('native:claude:abc', [turn('turn-c', 4 * MIN, 5 * MIN, { status: 'error' })]),
    ]);
    expect(firstError(t)).toEqual({ laneKey: 'native:claude:abc', turnId: 'turn-c' });
  });
});

describe('traceEvents', () => {
  let sequence = 0;
  const event = (kind: string, at: number, payload: object = {}, aggregate = 'session-a') =>
    ({
      event_id: `event-${++sequence}`,
      kind,
      aggregate_id: aggregate,
      aggregate_revision: 1,
      project_id: 'project-a',
      sequence,
      created_at: at,
      causation_id: '',
      payload,
    }) as unknown as DaemonEvent;

  it('lists approvals, checks, merges and session starts and ends newest first', () => {
    const rows = traceEvents([
      event('session.opened', MIN),
      event('agent.message.delta', 2 * MIN, { text: 'hello' }),
      event('agent.permission.requested', 3 * MIN, { request_id: 'r1', tool: 'Bash' }),
      event('session.gate_checked', 4 * MIN, { results: [{ name: 'test', exit_code: 0 }] }),
      event('session.merged', 5 * MIN, { to_sha: 'abcdef123456', additions: 9, deletions: 2 }),
      event('session.closed', 6 * MIN, { reason: 'merged' }),
    ]);
    expect(rows.map((r) => [r.kind, r.what])).toEqual([
      ['session', 'closed'],
      ['merge', 'merged'],
      ['gate', 'gate_passed'],
      ['approval', 'asked'],
      ['session', 'opened'],
    ]);
    expect(rows[1]).toMatchObject({ detail: 'abcdef1', added: 9, removed: 2 });
  });
});

const cell = (
  day: string,
  llm: number,
  extra: Partial<ProjectHeatmap['lanes'][number]['cells'][number]> = {},
) => ({ day, llm, tool: 0, error: 0, tokens: 0, commits: 0, ...extra });

const commit = (sha: string, at: number, day: string, laneKey: string | null): HeatCommit => ({
  sha,
  at,
  day,
  lane_key: laneKey,
  via: null,
  added: 1,
  removed: 0,
  subject: `subject of ${sha}`,
});

describe('heatCells', () => {
  const days = ['2026-03-01', '2026-03-02', '2026-03-03'];
  const heatmap: ProjectHeatmap = {
    days,
    lanes: [
      {
        key: 'session-main',
        title: 'main session',
        cells: [cell('2026-03-01', 1), cell('2026-03-02', 0), cell('2026-03-03', 2, { error: 2 })],
      },
      {
        key: 'native:codex:abc',
        title: 'codex session',
        cells: [
          cell('2026-03-01', 0, { tool: 3, commits: 1 }),
          cell('2026-03-02', 4),
          cell('2026-03-03', 0),
        ],
      },
    ],
    hours: days.map((day) => ({ day, calls: Array(24).fill(0), errors: Array(24).fill(0) })),
    commits: [
      commit('aaa', 1, '2026-03-01', 'native:codex:abc'),
      commit('bbb', 2, '2026-03-03', null),
      commit('ccc', 3, '2026-03-03', 'session-main'),
    ],
    merges: [],
  };

  it('spreads four busy cells over the four levels and leaves idle cells at zero', () => {
    const grid = heatCells(heatmap);
    expect(grid.lanes.map((lane) => lane.cells.map((c) => c.level))).toEqual([
      [1, 0, 2],
      [3, 4, 0],
    ]);
    expect(grid.lanes[1]!.cells[0]).toMatchObject({ calls: 3 });
  });
});

const span = (id: string, extra: Partial<TraceSpan> = {}): TraceSpan => ({
  id,
  parent: null,
  turn: 'turn-a',
  kind: 'tool',
  name: 'Read',
  start: 0,
  end: MIN,
  status: 'ok',
  timing: 'native',
  ...extra,
});

describe('laneStats', () => {
  it('totals the turns, calls and tokens, an open turn running to now', () => {
    const spans = [
      span('turn-a', { kind: 'turn', start: 0, end: 2 * MIN }),
      span('turn-b', {
        kind: 'turn',
        turn: 'turn-b',
        start: 3 * MIN,
        end: null,
        status: 'running',
      }),
      span('llm-1', { kind: 'llm', tokens: { input: 10, output: 5 } }),
      span('call-1', { status: 'error', commit: { sha: 'aaa', via: 'bash_output' } }),
    ];
    expect(laneStats(spans, 5 * MIN)).toMatchObject({
      turns: 2,
      llm: 1,
      tool: 1,
      error: 1,
      tokens: { input: 10, output: 5 },
      active_ms: 4 * MIN,
      commits: 1,
    });
  });
});

describe('stepRows', () => {
  it('drops the turn span and indents each nesting level up to two', () => {
    const spans = [
      span('turn-a', { kind: 'turn', name: 'turn', start: 0 }),
      span('call-1', { parent: 'turn-a', start: 1000 }),
      span('step-1', { parent: 'call-1', start: 2000 }),
      span('step-2', { parent: 'step-1', start: 3000 }),
      span('step-3', { parent: 'step-2', start: 4000 }),
      span('llm-1', { kind: 'llm', start: 5000 }),
    ];
    expect(stepRows(spans, 'turn-a').map((r) => [r.span.id, r.depth])).toEqual([
      ['call-1', 0],
      ['step-1', 1],
      ['step-2', 2],
      ['step-3', 2],
      ['llm-1', 0],
    ]);
  });
});

describe('traceRows with steps', () => {
  const t = trace([
    lane('session-main', [turn('turn-a', 0, MIN), turn('turn-b', 2 * MIN, 3 * MIN)]),
    lane('native:claude:abc', [turn('turn-c', 0, MIN)]),
  ]);
  const steps = (turnKey: string) => ({
    turnKey,
    spans: [
      span('turn-a', { kind: 'turn', name: 'turn' }),
      span('call-2', { start: 2000 }),
      span('call-1', { start: 1000 }),
    ],
  });

  it('puts the step rows right under their turn row', () => {
    const rows = traceRows(t, new Set(['session-main']), steps('session-main/turn-a'));
    expect(rows.map((r) => [r.kind, r.key])).toEqual([
      ['session', 'session-main'],
      ['turn', 'session-main/turn-a'],
      ['step', 'session-main/turn-a/call-1'],
      ['step', 'session-main/turn-a/call-2'],
      ['turn', 'session-main/turn-b'],
      ['session', 'native:claude:abc'],
    ]);
    expect(rows[2]).toMatchObject({ kind: 'step', depth: 0, turn: { id: 'turn-a' } });
  });
});

describe('zoomWindow', () => {
  const full = { from: 0, to: 60 * MIN };
  const idle = trace([]);
  /** To the millisecond. */
  const near = (got: TraceWindow | null, from: number, to: number) => {
    expect(got!.from).toBeCloseTo(from, 0);
    expect(got!.to).toBeCloseTo(to, 0);
  };

  it('keeps the time under the pointer in place', () => {
    const view = { from: 10 * MIN, to: 40 * MIN };
    const at = 20 * MIN;
    near(zoomWindow(view, full, at, 0.5, idle), 15 * MIN, 30 * MIN);
  });
});
