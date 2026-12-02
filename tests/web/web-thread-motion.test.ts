import type { SessionTurn } from '@pantheon/domain';
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DaemonEvent } from '@/data/sync';
import { buildTranscript, type TurnView } from '@/data/transcript';
import {
  pendingPermissions,
  turnStatus,
  turnStatusText,
  unplacedPermissions,
} from '@/screens/sessions/model';
import { Items } from '@/screens/sessions/parts';
import { RequestSlot } from '@/screens/sessions/SessionsScreen';
import { zh } from './i18n-setup.js';

const turn = (id: string, extra: Partial<SessionTurn> = {}): SessionTurn => ({
  id,
  revision: 1,
  project_id: 'project-a',
  session_id: 'session-main',
  input: `input of ${id}`,
  kind: 'send',
  delivery: 'delivered',
  state: 'running',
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
  aggregate_revision: sequence,
  project_id: 'project-a',
  causation_id: 'cause',
  created_at,
  payload,
});

const view = (extra: Partial<TurnView> = {}): TurnView => ({
  turn: turn('turn-1'),
  at: 500,
  started_at: 1_000,
  ended_at: null,
  text: '',
  usage: null,
  end: null,
  items: [],
  ...extra,
});

describe('turn status line', () => {
  it('names the running tool and counts from the tool start', () => {
    const status = turnStatus(
      view({
        items: [
          { kind: 'tool', id: 'a', name: 'Read', input: {}, ok: true, started_at: 1_100 },
          { kind: 'tool', id: 'b', name: 'Bash', input: { command: 'ls' }, started_at: 2_000 },
        ],
      }),
      null,
    );
    expect(status.kind).toBe('tool');
    expect(turnStatusText(status, 36_000)).toBe('运行 Bash，34 秒');
  });

  it('asks for an approval or an answer while a request waits, without a clock', () => {
    const approval = turnStatus(view(), 'approval');
    expect(approval.kind).toBe('approval');
    expect(turnStatusText(approval, 99_000)).toBe(zh('sessions.thread.status.approval'));
    const question = turnStatus(view(), 'question');
    expect(turnStatusText(question, 99_000)).toBe(zh('sessions.thread.status.question'));
  });
});

describe('permission cards and their results', () => {
  const needs = { items: [], loading: false, error: null, reload: () => {} };
  const requested = (sequence: number) =>
    event(sequence, 'agent.permission.requested', 'session-main', {
      turn_id: 'turn-1',
      request_id: 'req-1',
      tool: 'Bash',
      detail: { input: { command: 'rm -rf build' } },
    });
  const approval = (sequence: number, kind: string, state: string) =>
    event(sequence, kind, 'approval-1', {
      session_id: 'session-main',
      kind: 'permission',
      request_id: 'req-1',
      tool: 'Bash',
      state,
    });

  const thread = (events: DaemonEvent[]) => {
    const transcript = buildTranscript([turn('turn-1')], events);
    const pending = pendingPermissions(events, 'session-main');
    const items = createElement(Items, {
      items: transcript.turns[0]!.items,
      verbose: false,
      ended: false,
      folders: [],
      sessionId: 'session-main',
      owner: 'turn-1',
      request: (item, enter) =>
        createElement(RequestSlot, {
          key: item.id,
          item,
          permission: pending.find((p) => p.request === item.id),
          needs,
          folders: [],
          enter,
        }),
    });
    return {
      html: renderToStaticMarkup(items),
      unplaced: unplacedPermissions(pending, transcript),
    };
  };

  it('ties a waiting card to its request and leaves it off the list below the thread', () => {
    const { html, unplaced } = thread([requested(1), approval(2, 'approval.requested', 'pending')]);
    expect(html).toContain('aria-label="权限请求 Bash"');
    expect(html).not.toContain('ss-resolved');
    expect(unplaced).toEqual([]);
  });

  it('shows one result row once the request is answered', () => {
    const { html, unplaced } = thread([
      requested(1),
      approval(2, 'approval.requested', 'pending'),
      approval(3, 'approval.approved', 'approved'),
    ]);
    expect(html.match(/class="ss-resolved/g)).toHaveLength(1);
    expect(html).not.toContain('权限请求');
    expect(unplaced).toEqual([]);
  });

  it('keeps a waiting card below the thread when its request is not in the transcript', () => {
    const events = [approval(1, 'approval.requested', 'pending')];
    const pending = pendingPermissions(events, 'session-main');
    expect(unplacedPermissions(pending, buildTranscript([turn('turn-1')], events))).toEqual(
      pending,
    );
  });
});
