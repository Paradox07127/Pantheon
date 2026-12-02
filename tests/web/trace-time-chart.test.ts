import { describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { TraceTimeAllocation, TraceTimeEvidence } from '@pantheon/domain';
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { useId: 'time-id' }),
);
import { TraceTimeChart } from '@/screens/trace/TraceTimeChart';
import { mount, nodes, text } from './web-hook-host.js';

const MIN = 60_000;
const call: TraceTimeEvidence = {
  lane_key: 'lane-a',
  turn_id: 'turn-1',
  id: 'call-1',
  operation: 'shell',
  at: Date.UTC(2026, 10, 13, 10, 30),
  source: 'native',
};
const allocation = (extra: Partial<TraceTimeAllocation> = {}): TraceTimeAllocation => ({
  from: 0,
  to: 0,
  wall_ms: 91 * MIN,
  wall: [
    { kind: 'llm', ms: 38 * MIN, evidence: [] },
    { kind: 'tool', ms: 21 * MIN, evidence: [call] },
    { kind: 'approval', ms: 14 * MIN, evidence: [] },
    { kind: 'subagent', ms: 9 * MIN, evidence: [] },
    { kind: 'queue', ms: 5 * MIN, evidence: [] },
    { kind: 'parallel', ms: 2 * MIN, evidence: [], concurrent: [] },
    { kind: 'compact', ms: 1 * MIN, evidence: [] },
    { kind: 'unknown', ms: 1 * MIN, evidence: [] },
  ],
  work_ms: 120 * MIN,
  work: [{ kind: 'tool', ms: 120 * MIN, evidence: [call] }],
  turns: 38,
  operations: 412,
  untimed_operations: 37,
  unplaced_operations: 3,
  gate_ms: 8 * MIN + 12_000,
  gates: 6,
  live: true,
  partial: true,
  native: 'unavailable',
  ...extra,
});

function chart(data: TraceTimeAllocation, onEvidence?: (item: TraceTimeEvidence) => void) {
  return mount(() =>
    TraceTimeChart({
      query: { data, loading: false, error: null, reload() {} },
      titleOf: () => 'Refund idempotency',
      onEvidence,
    }),
  );
}
const cls = (tree: ReactNode, name: string) =>
  nodes(tree).filter((n) =>
    String(n.props.className ?? '')
      .split(' ')
      .includes(name),
  );
const one = (tree: ReactNode, name: string) => {
  const found = cls(tree, name);
  expect(found, name).toHaveLength(1);
  return found[0]!;
};

describe('time breakdown chart', () => {
  it('draws six groups in the bar with the total written beside it', () => {
    const tree = chart(allocation()).value;
    const bar = one(tree, 'trc-time-bar');
    const parts = (bar.props.children as ReactElement<any>[]).map((part) => [
      part.props['data-group'],
      part.props.style['--n'] / MIN,
    ]);
    expect(parts).toEqual([
      ['model', 38],
      ['tool', 21],
      ['approval', 14],
      ['subagent', 9],
      ['queue', 5],
      ['other', 4],
    ]);
    expect(bar.props.role).toBe('img');
    expect(bar.props['aria-label']).toBe(
      '墙钟 1 小时 31 分：模型 38 分钟，工具 21 分钟，等你批准 14 分钟，子 agent 9 分钟，排队 5 分钟，其他 4 分钟',
    );
    expect(text(one(tree, 'trc-time-total'))).toBe('1 小时 31 分');
  });
});
