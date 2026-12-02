import { afterEach, describe, expect, it } from 'vitest';
import type { Entity, Session, SessionTurn } from '@pantheon/domain';
import { fixture, user } from '../helpers.js';

const base = Date.parse('2026-01-01T12:00:00Z');
const at = (seconds: number) => base + seconds * 1000;
const iso = (seconds: number) => new Date(at(seconds)).toISOString();

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function traceFixture() {
  let clock = base;
  const f = await fixture({ now: () => clock });
  cleanups.push(() => f.close());
  const record = (time: number, kind: string, entity: Entity, payload: unknown = {}) => {
    clock = time;
    return f.store.event(kind, entity, f.project.id, payload);
  };
  const session = (id: string, extra: Partial<Session> = {}) =>
    f.store.insert<Session>('sessions', {
      id,
      revision: 1,
      project_id: f.project.id,
      runtime: f.adapter.name,
      title: `Session ${id}`,
      state: 'open',
      turn_count: 0,
      ...extra,
    });
  /** A completed turn running from start to end. */
  const turn = (
    owner: Session,
    id: string,
    start: number,
    end: number,
    extra: Partial<SessionTurn> = {},
  ) => {
    const turn = f.store.insert<SessionTurn>('session_turns', {
      id,
      revision: 1,
      project_id: owner.project_id,
      session_id: owner.id,
      input: 'Check the project',
      kind: 'send',
      delivery: 'delivered',
      state: 'completed',
      ...extra,
    });
    record(start, 'turn.running', turn);
    record(end, 'turn.completed', turn);
    return turn;
  };
  const tool = (
    owner: Session,
    turnId: string,
    id: string,
    start: number,
    end: number,
    ok = true,
  ) => {
    record(start, 'agent.tool.started', owner, {
      kind: 'tool.started',
      key: `${id}:started`,
      provider_sequence: 1,
      turn_id: turnId,
      tool_call_id: id,
      name: 'Bash',
    });
    record(end, 'agent.tool.completed', owner, {
      kind: 'tool.completed',
      key: `${id}:completed`,
      provider_sequence: 2,
      turn_id: turnId,
      tool_call_id: id,
      ok,
    });
  };
  const query = (from?: string, to?: string, bucketMs?: number) =>
    f.control.projectTrace(user, f.project.id, from, to, bucketMs);
  return {
    ...f,
    setClock: (time: number) => (clock = time),
    record,
    session,
    turn,
    tool,
    query,
  };
}

/** Two sessions of two turns each; the first turn of the first runs a passing and a failing tool. */
async function eventsFixture() {
  const f = await traceFixture();
  const first = f.session('first'),
    second = f.session('second');
  f.turn(first, 'first-turn-1', at(10), at(20), {
    usage: { input_tokens: 100, output_tokens: 20 },
  });
  f.tool(first, 'first-turn-1', 'passing-tool', at(12), at(14));
  f.tool(first, 'first-turn-1', 'failing-tool', at(16), at(18), false);
  f.turn(first, 'first-turn-2', at(30), at(40));
  f.turn(second, 'second-turn-1', at(15), at(25));
  f.turn(second, 'second-turn-2', at(50), at(60));
  f.setClock(at(100));
  return { ...f, first, second };
}

describe('project trace from the event log', () => {
  it('summarizes recorded tool inputs and preserves reported shell exit codes', async () => {
    const f = await traceFixture();
    const owner = f.session('tools');
    f.turn(owner, 'tools-turn', at(0), at(30));
    const calls = [
      {
        name: 'commandExecution',
        input: { command: 'x'.repeat(250) },
        summary: 'x'.repeat(200),
        output: { exitCode: 7 },
      },
      { name: 'WebSearch', input: { query: 'trace latency' }, summary: 'trace latency' },
      {
        name: 'Agent',
        input: { description: 'Inspect trace data', prompt: 'Long prompt' },
        summary: 'Inspect trace data',
      },
      { name: 'Read', input: { file_path: 'trace.ts' }, summary: 'trace.ts' },
      { name: 'fileChange', input: { changes: [{ path: 'trace.ts' }] }, summary: 'trace.ts' },
      { name: 'Bash', input: { command: 'true' }, summary: 'true', output: { exitCode: 0 } },
    ];
    for (const [index, call] of calls.entries()) {
      f.record(at(index + 1), 'agent.tool.started', owner, {
        tool_call_id: `call-${index}`,
        turn_id: 'tools-turn',
        name: call.name,
        input: call.input,
      });
      f.record(at(index + 2), 'agent.tool.completed', owner, {
        tool_call_id: `call-${index}`,
        turn_id: 'tools-turn',
        ok: true,
        output: call.output,
      });
    }
    const { spans } = await f.control.sessionTrace(user, f.project.id, owner.id);
    for (const [index, call] of calls.entries()) {
      const span = spans.find((span) => span.id === `call-${index}`)!;
      expect(span.input_summary).toBe(call.summary);
      expect(span.exit_code).toBe(call.output?.exitCode);
      expect(span).not.toHaveProperty('tokens');
      expect(span).not.toHaveProperty('retry_count');
      if (!call.summary) expect(span).not.toHaveProperty('input_summary');
      if (!call.output) expect(span).not.toHaveProperty('exit_code');
    }
  });

  it('lists each session as a lane with its turns, tool calls, errors and active time', async () => {
    const f = await eventsFixture();
    const trace = await f.query(iso(0), iso(100));
    expect(trace).toMatchObject({ epoch: null, indexing: null, from: iso(0), to: iso(100) });
    expect(trace.lanes.map(({ lane }) => [lane.key, lane.source, lane.title])).toEqual([
      ['first', 'pantheon', 'Session first'],
      ['second', 'pantheon', 'Session second'],
    ]);
    expect(trace.stats).toEqual({
      sessions: 2,
      turns: 4,
      llm: 0,
      tool: 2,
      error: 1,
      tokens: { input: 100, output: 20 },
      // The other three turns ran without reporting usage.
      turns_without_usage: 3,
      tool_duration_p50_ms: 2000,
      tool_duration_p95_ms: 2000,
      // [10, 25] with both first turns, then [30, 40] and [50, 60].
      active_ms: 35_000,
      commits: 0,
    });
    expect(trace.lanes[0]!.stats).toMatchObject({ sessions: 1, turns: 2, tool: 2, error: 1 });
    expect(trace.lanes[0]!.stats.active_ms).toBe(20_000);
    expect(trace.lanes[1]!.stats).toMatchObject({ turns: 2, tool: 0, error: 0, active_ms: 20_000 });
  });
});

describe('project heatmap', () => {
  const local = (hour: number, minute = 0) => new Date(2026, 9, 30, hour, minute).getTime();

  it('counts the project calls and errors per local hour of each day', async () => {
    const f = await traceFixture();
    const morning = f.session('morning'),
      afternoon = f.session('afternoon');
    f.turn(morning, 'morning-turn', local(9, 10), local(9, 50));
    f.tool(morning, 'morning-turn', 'morning-passing', local(9, 20), local(9, 25));
    f.tool(morning, 'morning-turn', 'morning-failing', local(9, 30), local(9, 35), false);
    f.turn(afternoon, 'afternoon-turn', local(14), local(14, 30));
    f.tool(afternoon, 'afternoon-turn', 'afternoon-passing', local(14, 10), local(14, 15));
    f.setClock(new Date(2026, 9, 31, 12).getTime());

    const heatmap = await f.control.projectHeatmap(user, f.project.id, '7');
    expect(heatmap.hours.map((entry) => entry.day)).toEqual(heatmap.days);
    const hoursOf = (counts: number[]) =>
      Object.fromEntries(counts.flatMap((count, hour) => (count ? [[hour, count]] : [])));
    const october30 = heatmap.hours[heatmap.days.indexOf('2026-10-30')]!;
    expect(october30.calls).toHaveLength(24);
    expect(october30.errors).toHaveLength(24);
    expect(hoursOf(october30.calls)).toEqual({ 9: 2, 14: 1 });
    expect(hoursOf(october30.errors)).toEqual({ 9: 1 });
    for (const [index, entry] of heatmap.hours.entries()) {
      const cells = heatmap.lanes.map((lane) => lane.cells[index]!);
      const sum = (counts: number[]) => counts.reduce((total, count) => total + count, 0);
      expect(sum(entry.calls)).toBe(sum(cells.map((cell) => cell.llm + cell.tool)));
      expect(sum(entry.errors)).toBe(sum(cells.map((cell) => cell.error)));
    }
  });
});
