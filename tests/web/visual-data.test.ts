import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, unmountAll } from './web-hook-host.js';
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
import { useBoard } from '@/data/board';
import { useVisual } from '@/data/visuals';

let revision = 1;
const command = vi.fn(async (sent: { type: string; input: Record<string, unknown> }) => {
  if (sent.type === 'visual.read')
    return {
      ok: true,
      value: {
        id: sent.input.visual_id,
        revision,
        project_id: 'project-1',
        session_id: 'session-1',
        title: `drawing ${revision}`,
        kind: 'mermaid',
        spec: { source: 'graph LR\na-->b' },
        created_at: 1,
        updated_at: 1,
      },
    };
  if (sent.type === 'visual.list') return { ok: true, value: { visuals: [] } };
  return { ok: true, value: {} };
});
const reads = (type: string) => command.mock.calls.filter(([sent]) => sent.type === type);

const drawn = (sequence: number, visual_id: string, project_id = 'project-1') => ({
  event_id: `event-${sequence}`,
  sequence,
  kind: 'visual.drawn',
  project_id,
  aggregate_id: 'session-1',
  payload: { visual_id, title: 'x', kind: 'mermaid', revision: 2 },
});

beforeEach(() => {
  vi.useFakeTimers();
  revision = 1;
  command.mockClear();
  vi.stubGlobal('window', { pantheon: { command } });
  useBoard.setState({ events: [], resync: 0 });
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('visual reads', () => {
  it('reads a visual again after the session draws it again, and not after other drawings', async () => {
    const h = mount(() => useVisual('visual-1'));
    await h.flush();
    expect(h.value.data?.title).toBe('drawing 1');
    expect(reads('visual.read')).toHaveLength(1);

    useBoard.setState({ events: [drawn(5, 'visual-other')] as never });
    h.render();
    await vi.advanceTimersByTimeAsync(1000);
    await h.flush();
    expect(reads('visual.read')).toHaveLength(1);

    revision = 2;
    useBoard.setState({ events: [drawn(5, 'visual-other'), drawn(6, 'visual-1')] as never });
    h.render();
    await vi.advanceTimersByTimeAsync(1000);
    await h.flush();
    expect(reads('visual.read')).toHaveLength(2);
    expect(h.value.data?.title).toBe('drawing 2');
  });

  it('says a visual that no longer exists is gone', async () => {
    command.mockImplementationOnce(
      async () =>
        ({ ok: false, error: { code: 'not_found', message: 'visuals/visual-1' } }) as never,
    );
    const h = mount(() => useVisual('visual-1'));
    await h.flush();
    expect(h.value).toMatchObject({ data: null, gone: true });
  });
});
