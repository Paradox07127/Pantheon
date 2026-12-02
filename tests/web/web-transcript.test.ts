import type { Session, SessionTurn } from '@pantheon/domain';
import { describe, expect, it } from 'vitest';
import type { DaemonEvent } from '@/data/sync';
import { mergeEvents } from '@/data/logs';
import { buildTranscript, composeState, sessionTitle } from '@/data/transcript';
import { zh } from './i18n-setup.js';

const session = (id: string, state: Session['state'], extra: Partial<Session> = {}): Session => ({
  id,
  revision: 1,
  project_id: 'project-a',
  runtime: 'fixture',
  state,
  turn_count: 0,
  ...extra,
});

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
): DaemonEvent => ({
  sequence,
  event_id: `event-${sequence}`,
  kind,
  aggregate_id,
  aggregate_revision: 1,
  project_id: 'project-a',
  causation_id: 'cause',
  created_at: 1_000 + sequence,
  payload,
});

const delta = (sequence: number, turn_id: string, text: string) =>
  event(sequence, 'agent.message.delta', 'session-main', { turn_id, text });

describe('session events', () => {
  it('keeps one copy of an event that both the history read and the reconnected stream carry', () => {
    const history = [delta(1, 'turn-1', 'Hel'), delta(2, 'turn-1', 'lo')];
    // After a reconnect the stream replays from its cursor, so event 2 arrives again.
    const replayed = [delta(2, 'turn-1', 'lo'), delta(3, 'turn-1', '!')];
    const merged = mergeEvents(history, replayed);
    expect(merged.map((e) => e.event_id)).toEqual(['event-1', 'event-2', 'event-3']);
    expect(buildTranscript([turn('turn-1')], merged).turns[0]!.text).toBe('Hello!');
  });

  it('puts each turn’s output, usage, delivery event and end state under that turn', () => {
    const turns = [turn('turn-1'), turn('turn-2', { kind: 'steer', state: 'failed' })];
    const events = [
      event(1, 'turn.queued', 'turn-1'),
      delta(2, 'turn-1', 'first'),
      event(3, 'agent.usage.updated', 'session-main', {
        turn_id: 'turn-1',
        input_tokens: 10,
        cost_source: 'unknown',
      }),
      event(4, 'turn.completed', 'turn-1', { error: undefined }),
      event(5, 'turn.queued', 'turn-2'),
      event(6, 'session.turn.delivery', 'turn-2', { delivery: 'failed', reason: 'unsupported' }),
      event(7, 'turn.failed', 'turn-2', { error: 'adapter refused' }),
      delta(8, 'turn-unknown', 'stray'),
      event(9, 'agent.tool.started', 'session-main', { turn_id: 'turn-2', name: 'Read' }),
    ];
    const { turns: views, loose } = buildTranscript(turns, events);
    expect(views[0]).toMatchObject({
      at: 1_001,
      text: 'first',
      usage: { input_tokens: 10 },
      end: { state: 'completed', error: null },
    });
    expect(views[1]).toMatchObject({
      at: 1_005,
      text: '',
      end: { state: 'failed', error: 'adapter refused' },
    });
    expect(views[1]!.items).toEqual([
      { kind: 'tool', id: '', name: 'Read', input: undefined, started_at: 1_009 },
    ]);
    expect(loose.text).toBe('stray');
    expect(loose.items).toEqual([{ kind: 'text', text: 'stray' }]);
  });

  const started = (sequence: number, turn_id: string, id: string, extra: object = {}) =>
    event(sequence, 'agent.tool.started', 'session-main', {
      turn_id,
      tool_call_id: id,
      name: 'Bash',
      input: { command: `run ${id}` },
      native_type: 'assistant',
      ...extra,
    });
  const completed = (sequence: number, turn_id: string, id: string, extra: object = {}) =>
    event(sequence, 'agent.tool.completed', 'session-main', {
      turn_id,
      tool_call_id: id,
      ok: true,
      output: { content: `out ${id}` },
      ...extra,
    });

  it('keeps text, tool calls and other events of a turn in sequence order', () => {
    const events = [
      delta(1, 'turn-1', 'Let me '),
      delta(2, 'turn-1', 'look.'),
      started(3, 'turn-1', 'call-a'),
      event(4, 'agent.native', 'session-main', { turn_id: 'turn-1', native_type: 'hook_started' }),
      completed(5, 'turn-1', 'call-a'),
      delta(6, 'turn-1', 'Done.'),
      event(7, 'agent.usage.updated', 'session-main', { turn_id: 'turn-1', input_tokens: 1 }),
    ];
    const view = buildTranscript([turn('turn-1')], events).turns[0]!;
    expect(view.text).toBe('Let me look.Done.');
    expect(view.usage).toEqual({ turn_id: 'turn-1', input_tokens: 1 });
    expect(view.items.map((i) => i.kind)).toEqual(['text', 'tool', 'event', 'text']);
    expect(view.items[0]).toEqual({ kind: 'text', text: 'Let me look.' });
    expect(view.items[1]).toEqual({
      kind: 'tool',
      id: 'call-a',
      name: 'Bash',
      input: { command: 'run call-a' },
      output: { content: 'out call-a' },
      ok: true,
      started_at: 1_003,
      completed_at: 1_005,
    });
    expect(view.items[3]).toEqual({ kind: 'text', text: 'Done.' });
  });

  it('pairs completions with their starts by call id, whatever comes between', () => {
    const events = [
      started(1, 'turn-1', 'call-a'),
      started(2, 'turn-1', 'call-b'),
      completed(3, 'turn-1', 'call-b', { ok: false }),
      completed(4, 'turn-1', 'call-a'),
    ];
    const items = buildTranscript([turn('turn-1')], events).turns[0]!.items;
    expect(items.map((i) => (i.kind === 'tool' ? [i.id, i.ok] : i.kind))).toEqual([
      ['call-a', true],
      ['call-b', false],
    ]);
  });
});

describe('sending to a session', () => {
  it('allows only steer while a turn runs and says why send is off', () => {
    const state = composeState(session('s', 'running'));
    expect(state.steer.enabled).toBe(true);
    expect(state.send).toEqual({
      enabled: false,
      reason: zh('data.transcript.compose.turnRunning'),
    });
  });

  it.each([
    ['being merged', { merge: { state: 'running' } }],
    ['being discarded', { stop_requested: { reason: 'user', at: 1, by: 'user' } }],
    ['finishing a rollback', { rollback_pending: { checkpoint: 'c', turn_id: 't' } }],
    ['that is archived', { archived_at: '2026-01-01T00:00:00.000Z' }],
  ] as [string, Partial<Session>][])('gives a reason for both on a session %s', (_, extra) => {
    for (const s of ['open', 'running'] as const) {
      const state = composeState(session('s', s, extra));
      for (const a of [state.send, state.steer]) {
        expect(a.enabled).toBe(false);
        expect(a.reason).toBeTruthy();
      }
    }
  });
});

describe('session titles', () => {
  const context = {
    projects: [{ id: 'project-a', name: 'Alpha' }],
    session_turns: [
      { session_id: 'mine', input: 'Plan the billing rewrite' },
      { session_id: 'raw', input: '{"goal":"x"}' },
    ],
  };

  it('uses the saved title before the native title and the first message', () => {
    const s = session('mine', 'open', {
      title: 'Billing rewrite',
      native_title: 'Alpha · Fix flaky tests',
    });
    expect(sessionTitle(s, context)).toBe('Billing rewrite');
  });
});

describe('review sessions', () => {
  it('keeps a reviewer session read-only even when open', () => {
    const state = composeState(session('s', 'open', { review_id: 'review-1' }));
    expect(state.send.enabled).toBe(false);
    expect(state.steer.enabled).toBe(false);
    expect(state.send.reason).toBeTruthy();
  });
});
