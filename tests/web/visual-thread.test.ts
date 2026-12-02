import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SessionTurn, Visual } from '@pantheon/domain';
const mock = vi.hoisted(() => ({
  read: { data: null, loading: true, error: null, gone: false } as {
    data: unknown;
    loading: boolean;
    error: string | null;
    gone: boolean;
  },
  asked: [] as (string | null)[],
}));
vi.mock('@/data/visuals', async (actual) => ({
  ...(await actual<object>()),
  useVisual: (visualId: string | null) => {
    mock.asked.push(visualId);
    return mock.read;
  },
}));
import type { DaemonEvent } from '@/data/sync';
import { buildTranscript } from '@/data/transcript';
import { Items } from '@/screens/sessions/parts';
import { zh } from './i18n-setup.js';

const turn = (id: string): SessionTurn => ({
  id,
  revision: 1,
  project_id: 'project-a',
  session_id: 'session-main',
  input: `input of ${id}`,
  kind: 'send',
  delivery: 'delivered',
  state: 'completed',
});

let sequence = 0;
const event = (kind: string, aggregate_id: string, payload: unknown = {}): DaemonEvent => {
  sequence++;
  return {
    sequence,
    event_id: `event-${sequence}`,
    kind,
    aggregate_id,
    aggregate_revision: 1,
    project_id: 'project-a',
    causation_id: 'cause',
    created_at: 1_000 + sequence,
    payload,
  };
};

const spec = { candles: [{ time: '2026-01-02', open: 1, high: 2, low: 0.5, close: 1.5 }] };
const drawInput = (title: string) => ({ title, kind: 'kline', spec });

/** The events of one draw call in a turn: the call, the drawing it makes and the call's result. */
const draw = (turnId: string, call: string, visualId: string, revision = 1, title = 'Refunds') => [
  event('agent.tool.started', 'session-main', {
    turn_id: turnId,
    tool_call_id: call,
    name: 'mcp__pantheon__draw',
    input: drawInput(title),
  }),
  event('visual.drawn', 'session-main', { visual_id: visualId, title, kind: 'kline', revision }),
  event('agent.tool.completed', 'session-main', {
    turn_id: turnId,
    tool_call_id: call,
    ok: true,
    output: JSON.stringify({ receipt: { visual_id: visualId, revision } }),
  }),
];

beforeEach(() => {
  sequence = 0;
  mock.asked = [];
  mock.read = { data: null, loading: true, error: null, gone: false };
});

describe('the draw call and its card', () => {
  const render = (verbose = false) => {
    const view = buildTranscript([turn('turn-1')], draw('turn-1', 'call-1', 'visual-1'));
    return renderToStaticMarkup(
      createElement(Items, {
        items: view.turns[0]!.items,
        verbose,
        ended: true,
        folders: [],
        sessionId: 'session-main',
        owner: 'turn-1',
      }),
    );
  };

  it('draws the visual by its id inline under the call', () => {
    mock.read = {
      data: {
        id: 'visual-1',
        revision: 1,
        project_id: 'project-a',
        session_id: 'session-main',
        title: 'Refunds',
        kind: 'kline',
        spec,
        created_at: 1,
        updated_at: 1,
      } satisfies Visual,
      loading: false,
      error: null,
      gone: false,
    };
    const html = render();
    expect(mock.asked).toContain('visual-1');
    expect(html).toMatch(/<section class="vis" data-inline="true" aria-label="Refunds">/);
    expect(html).toContain('height:280px');
    expect(html.indexOf(zh('visual.tool.draw'))).toBeLessThan(html.indexOf('class="vis"'));
  });

  it('says so in place of the card once the visual is deleted', () => {
    mock.read = { data: null, loading: false, error: null, gone: true };
    const html = render();
    expect(html).toContain(`<p class="vis-gone">${zh('visual.card.deleted')}</p>`);
    expect(html).not.toContain('role="alert"');
  });
});
