import { describe, expect, it } from 'vitest';
import type { DaemonEvent } from '@/data/sync';
import { failureText } from '@/lib/daemon-text';
import { needsYouTrigger } from '@/data/needs-you';
import { zh } from './i18n-setup.js';

const reason = (id: string) => zh(`data.reason.${id}`);

const event = (sequence: number, kind: string): DaemonEvent => ({
  sequence,
  event_id: `event-${sequence}`,
  kind,
  aggregate_id: 'aggregate',
  aggregate_revision: 1,
  project_id: 'project',
  causation_id: 'command',
  created_at: sequence,
  payload: {},
});

describe('refetch trigger', () => {
  it('is the sequence of the newest relevant event, and 0 without one', () => {
    expect(needsYouTrigger([])).toBe(0);
    expect(needsYouTrigger([event(1, 'session.turn.delivery')])).toBe(0);
    const events = [
      event(1, 'approval.requested'),
      event(2, 'session.reconciling'),
      event(3, 'session.turn.delivery'),
    ];
    expect(needsYouTrigger(events)).toBe(2);
    expect(needsYouTrigger([...events, event(4, 'session.turn.delivery')])).toBe(2);
    expect(needsYouTrigger([...events, event(4, 'approval.approved')])).toBe(4);
  });
});

it.each([
  [
    'adds the daemon message to a failure whose code has no Chinese reason',
    'mystery_code',
    'Run still has missing artifacts',
    'mystery_code：Run still has missing artifacts',
  ],
  [
    'keeps the daemon message after the Chinese reason of a failure',
    'resource_busy',
    'Existing progression must complete before a new goal',
    `${reason('resourceBusy')}（Existing progression must complete before a new goal）`,
  ],
  [
    'asks for another click after a revision conflict, since the board was refreshed',
    'revision_conflict',
    'Supply the current revision',
    `${zh('data.failure.refreshed')}（Supply the current revision）`,
  ],
  [
    'lists each shared file with the other sessions that changed it, not the daemon message',
    'shared_paths',
    'Shared paths: notes.txt (s2: Edit notes). To land anyway, pass the confirmed paths in allow_shared_paths.',
    '别的会话也改了这些文件：notes.txt（Edit notes），app.ts（Edit notes, Fix build）',
    {
      paths: [
        { path: 'notes.txt', sessions: [{ id: 's2', title: 'Edit notes' }] },
        {
          path: 'app.ts',
          sessions: [
            { id: 's2', title: 'Edit notes' },
            { id: 's3', title: 'Fix build' },
          ],
        },
      ],
    },
  ],
])('%s', (_, code, message, expected, details?: Record<string, unknown>) => {
  expect(failureText({ code, message, ...(details ? { details } : {}) })).toBe(expected);
});
