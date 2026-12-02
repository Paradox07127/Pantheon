import type { SessionTurn } from '@pantheon/domain';
import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
const mock = vi.hoisted(() => ({
  board: {
    board: {
      sessions: [
        { id: 'session-main', runtime: 'claude', task: { lead_session_id: 'lead-1', id: 't1' } },
        { id: 'lead-1', runtime: 'codex' },
      ],
    },
    status: { state: 'live' },
    resync: 0,
  } as any,
}));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({
  useShell: Object.assign((selector: any) => selector({}), { getState: () => ({}) }),
}));
import type { DaemonEvent } from '@/data/sync';
import { buildTranscript, groupToolCalls, type ToolItem } from '@/data/transcript';
import { Items } from '@/screens/sessions/parts';
import { ThreadTurn } from '@/screens/sessions/SessionsScreen';
import { traceRows } from '@/screens/sessions/trace';

const turn = (id: string, extra: Partial<SessionTurn> = {}): SessionTurn => ({
  id,
  revision: 1,
  project_id: 'project-a',
  session_id: 'session-main',
  input: `input of ${id}`,
  kind: 'send',
  delivery: 'delivered',
  state: 'completed',
  ...extra,
});

const event = (
  sequence: number,
  kind: string,
  aggregate_id: string,
  payload: unknown = {},
  created_at = 1_000 + sequence,
): DaemonEvent => ({
  sequence,
  event_id: `event-${sequence}`,
  kind,
  aggregate_id,
  aggregate_revision: 1,
  project_id: 'project-a',
  causation_id: 'cause',
  created_at,
  payload,
});

const call = (id: string, extra: Partial<ToolItem> = {}): ToolItem => ({
  kind: 'tool',
  id,
  name: 'Bash',
  input: { command: `run ${id}` },
  ...extra,
});

describe('tool call groups', () => {
  it('folds two or more consecutive calls into one group', () => {
    const blocks = groupToolCalls([call('a'), call('b'), call('c')]);
    expect(blocks).toEqual([{ kind: 'group', calls: [call('a'), call('b'), call('c')] }]);
  });
});

describe('who sent a turn', () => {
  const header = (extra: Partial<SessionTurn>) => {
    const view = buildTranscript([turn('turn-1', extra)], []).turns[0]!;
    return renderToStaticMarkup(
      createElement(ThreadTurn, {
        view: { ...view, at: Date.UTC(2026, 10, 10, 2, 21) },
        folders: [],
        status: { kind: 'ended', tool: null, since: null },
        fresh: new Set<string>(),
        request: () => null,
        listed: null,
      }),
    );
  };

  // A baseline turn folds into the confirmed baseline card instead.
  it.each(['tracker', 'sync', 'continuation'] as const)(
    'shows a %s turn as a note from Pantheon, not a bubble of the user',
    (origin) => {
      const html = header({ origin, input: '[Pantheon] Task t1 reported done.' });
      expect(html).toMatch(/<div class="ss-sys" role="note">/);
      expect(html).toContain('<b>Pantheon</b>');
      expect(html).toContain('Task t1 reported done.');
      expect(html).not.toContain('[Pantheon]');
      expect(html).not.toContain('ss-user');
    },
  );
});

describe('answered requests', () => {
  const requested = (sequence: number, request_id: string, tool: string, detail: object) =>
    event(sequence, 'agent.permission.requested', 'session-main', {
      turn_id: 'turn-1',
      request_id,
      tool,
      detail,
    });
  const approval = (sequence: number, kind: string, request_id: string, extra: object) =>
    event(sequence, kind, `approval-${request_id}`, {
      session_id: 'session-main',
      kind: 'permission',
      request_id,
      ...extra,
    });

  const render = (events: DaemonEvent[]) => {
    const view = buildTranscript([turn('turn-1')], events).turns[0]!;
    return renderToStaticMarkup(
      createElement(Items, {
        items: view.items,
        verbose: false,
        ended: true,
        folders: [],
        sessionId: 'session-main',
      }),
    );
  };

  it('leaves a row with the tool, its argument and a denial with its reason', () => {
    const html = render([
      approval(1, 'approval.requested', 'req-1', { tool: 'WebFetch', state: 'pending' }),
      requested(2, 'req-1', 'WebFetch', { input: { url: 'https://docs.example.com/oauth' } }),
      approval(3, 'approval.rejected', 'req-1', {
        tool: 'WebFetch',
        state: 'rejected',
        decision_reason: '不要联网',
      }),
    ]);
    expect(html).toContain('WebFetch');
    expect(html).toContain('https://docs.example.com/oauth');
    expect(html).toContain('拒绝：不要联网');
    expect(html).not.toContain('permission.requested');
  });
});

describe('trace and usage', () => {
  it('has one row per turn with its time, calls and tokens, and a total', () => {
    const turns = [
      turn('turn-1', { usage: { input_tokens: 1_200, output_tokens: 300 } }),
      turn('turn-2', { state: 'running', usage: { input_tokens: 800, output_tokens: 50 } }),
    ];
    const events = [
      event(1, 'turn.queued', 'turn-1', {}, 10_000),
      event(2, 'turn.running', 'turn-1', {}, 11_000),
      event(3, 'agent.tool.started', 'session-main', { turn_id: 'turn-1', tool_call_id: 'a' }),
      event(4, 'agent.tool.started', 'session-main', { turn_id: 'turn-1', tool_call_id: 'b' }),
      event(5, 'turn.completed', 'turn-1', {}, 16_000),
      event(6, 'turn.queued', 'turn-2', {}, 20_000),
      event(7, 'agent.tool.started', 'session-main', { turn_id: 'turn-2', tool_call_id: 'c' }),
    ];
    const { rows, total } = traceRows(buildTranscript(turns, events).turns);
    expect(rows).toEqual([
      { id: 'turn-1', started: 11_000, duration: 5_000, tools: 2, input: 1_200, output: 300 },
      { id: 'turn-2', started: 20_000, duration: null, tools: 1, input: 800, output: 50 },
    ]);
    expect(total).toEqual({ duration: 5_000, tools: 3, input: 2_000, output: 350 });
  });
});
