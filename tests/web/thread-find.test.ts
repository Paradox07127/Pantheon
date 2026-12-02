import type { SessionTurn } from '@pantheon/domain';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { find, mount, text, unmountAll, type HookHost } from './web-hook-host.js';
const mock = vi.hoisted(() => ({ board: {} as any }));
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/data/logs', async (actual) => ({
  ...(await actual<object>()),
  useEventHistory: () => ({ events: [], error: null, reload() {} }),
}));
import { buildTranscript } from '@/data/transcript';
import { findMatches } from '@/screens/sessions/thread-model';
import { ThreadFind, useThreadFind } from '@/screens/sessions/ThreadFind';
import { zh } from './i18n-setup.js';

const turn = (id: string, input: string, extra: Partial<SessionTurn> = {}): SessionTurn => ({
  id,
  revision: 1,
  project_id: 'project-a',
  session_id: 'session-a',
  input,
  kind: 'send',
  delivery: 'delivered',
  state: 'completed',
  ...extra,
});
const event = (sequence: number, kind: string, payload: object) => ({
  sequence,
  event_id: `event-${sequence}`,
  kind,
  aggregate_id: 'session-a',
  aggregate_revision: sequence,
  project_id: 'project-a',
  causation_id: 'cause',
  created_at: 1_000 + sequence,
  payload,
});
const thread = () =>
  buildTranscript(
    [
      turn('turn-1', 'Check the webhook signature'),
      turn('turn-2', '[Lead] Rebase the webhook branch', { origin: 'lead' }),
    ],
    [
      event(1, 'agent.message.delta', { turn_id: 'turn-1', text: 'The Webhook reads the body.' }),
      event(2, 'agent.tool.started', {
        turn_id: 'turn-1',
        tool_call_id: 'call-1',
        name: 'Bash',
        input: { command: 'grep webhook' },
      }),
      event(3, 'agent.message.delta', { turn_id: 'turn-1', text: 'webhook webhook' }),
    ] as any,
  ).turns;

describe('search in the thread', () => {
  it("finds the query, case aside, in the user's messages and the agent's replies only", () => {
    expect(findMatches(thread(), 'WEBHOOK')).toEqual([
      { turn: 'turn-1', block: 'input', nth: 0 },
      { turn: 'turn-1', block: '0', nth: 0 },
      { turn: 'turn-1', block: '2', nth: 0 },
      { turn: 'turn-1', block: '2', nth: 1 },
      { turn: 'turn-2', block: 'input', nth: 0 },
    ]);
    expect(findMatches(thread(), 'Lead')).toEqual([]);
    expect(findMatches(thread(), '  ')).toEqual([]);
  });

  afterEach(() => {
    unmountAll();
    useThreadFind.getState().close();
  });
  const bar = () => mount(() => ThreadFind({ turns: thread(), scroller: { current: null } }));
  const input = (h: HookHost<any>) => find(h.value, (n) => n.type === 'input');
  const count = (h: HookHost<any>) => text(find(h.value, (n) => n.props['aria-live'] === 'polite'));
  const button = (h: HookHost<any>, label: string): ReactElement<any> =>
    find(h.value, (n) => n.type === 'button' && n.props['aria-label'] === label);
  const type = (h: HookHost<any>, value: string) => {
    input(h).props.onChange({ target: { value } });
    h.render();
  };

  it('counts the matches and steps through them both ways, wrapping at the ends', () => {
    const h = bar();
    expect(input(h).props['aria-label']).toBe(zh('sessions.thread.find'));
    expect(count(h)).toBe('');
    expect(button(h, zh('sessions.thread.findNext')).props.disabled).toBe(true);
    type(h, 'webhook');
    expect(count(h)).toBe('第 1 / 共 5');
    button(h, zh('sessions.thread.findNext')).props.onClick();
    h.render();
    expect(count(h)).toBe('第 2 / 共 5');
    button(h, zh('sessions.thread.findPrevious')).props.onClick();
    h.render();
    button(h, zh('sessions.thread.findPrevious')).props.onClick();
    h.render();
    expect(count(h)).toBe('第 5 / 共 5');
    input(h).props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} });
    h.render();
    expect(count(h)).toBe('第 1 / 共 5');
    type(h, 'nothing like it');
    expect(count(h)).toBe(zh('sessions.thread.findNone'));
    expect(button(h, zh('sessions.thread.findPrevious')).props.disabled).toBe(true);
  });
});
