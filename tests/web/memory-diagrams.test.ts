import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { Visual } from '@pantheon/domain';
import { find, mount, nodes, text, unmountAll } from './web-hook-host.js';
import { zh, zhf } from './i18n-setup.js';
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, {
    layoutEffect: true,
    useId: 'diagrams-id',
  }),
);
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
import { useBoard } from '@/data/board';
import { DiagramsGrid, type DiagramsState } from '@/screens/memory/DiagramsPage';

const visual = (id: string, extra: Partial<Visual> = {}): Visual =>
  ({
    id,
    revision: 1,
    project_id: 'project-1',
    session_id: 'session-1',
    title: `drawing ${id}`,
    kind: 'mermaid',
    spec: { source: 'graph LR\na-->b' },
    created_at: 1,
    updated_at: 1,
    pin: { size: 'M', position: 0 },
    ...extra,
  }) as Visual;

let pinned: Visual[] = [];
const command = vi.fn(
  async (sent: { type: string; input: Record<string, unknown> }): Promise<any> => {
    if (sent.type === 'visual.list') return { ok: true, value: { visuals: pinned } };
    if (sent.type === 'session.send') return { ok: true, value: { id: 'turn-1' } };
    return { ok: true, value: {} };
  },
);
const sent = (type: string) =>
  command.mock.calls.filter(([c]) => c.type === type).map(([c]) => c as any);

beforeEach(() => {
  pinned = [];
  command.mockClear();
  vi.stubGlobal('window', {
    pantheon: { command, query: command },
    addEventListener() {},
    removeEventListener() {},
  });
  useBoard.setState({
    events: [],
    resync: 0,
    board: {
      sessions: [{ id: 'session-1', state: 'open', revision: 4 }],
      session_turns: [],
    } as never,
  });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

const state = (extra: Partial<DiagramsState> = {}): DiagramsState => ({
  read: { data: [], loading: false, error: null, gone: false },
  editing: false,
  setEditing: vi.fn(),
  refreshable: [],
  refreshing: new Set(),
  started: new Map(),
  failed: new Set(),
  progress: null,
  refreshAll: vi.fn(),
  error: null,
  ...extra,
});
const grid = (diagrams: DiagramsState) =>
  mount(() => DiagramsGrid({ projectId: 'project-1', diagrams }));
const cards = (tree: ReactNode) => nodes(tree).filter((n) => n.props.visual);
const cells = (tree: ReactNode) => nodes(tree).filter((n) => n.props.className === 'mdg-cell');

describe('memory diagrams tab', () => {
  it('lays each pinned visual out as its card, in pinned order, over the columns of its width', () => {
    const data = [
      visual('v1', { pin: { size: 'S', width: 4, position: 0 } as Visual['pin'] }),
      visual('v2', { session_id: null }),
    ];
    const h = grid(state({ read: { data, loading: false, error: null, gone: false } }));
    expect(cards(h.value).map((c) => [c.props.visual.id, c.props.size])).toEqual([
      ['v1', 'S'],
      ['v2', 'M'],
    ]);
    expect(cells(h.value).map((c) => c.props['data-w'])).toEqual([4, 6]);
    expect(cards(h.value).map((c) => typeof c.props.onRefresh)).toEqual(['function', 'function']);
    expect(cards(h.value).map((c) => c.props.redrawable)).toEqual([true, false]);
    expect(text(h.value)).toContain(`${zh('memory.diagrams.pinned')}2`);
  });

  it('sends the new pinned order when a diagram is dropped before another while editing', async () => {
    const data = [visual('v1'), visual('v2')];
    const h = grid(
      state({ editing: true, read: { data, loading: false, error: null, gone: false } }),
    );
    const grip = find(
      h.value,
      (n) => n.props['aria-label'] === zhf('memory.diagrams.drag', { title: 'drawing v2' }),
    );
    grip.props.onDragStart({
      dataTransfer: { setData() {}, setDragImage() {}, effectAllowed: '' },
      currentTarget: { closest: () => null },
    });
    h.render();
    const target = cells(h.value)[0] as ReactElement<any>;
    target.props.onDragOver({ preventDefault() {} });
    target.props.onDrop({ preventDefault() {} });
    h.render();
    await h.flush();
    expect(sent('visual.arrange').map((c) => c.input)).toEqual([
      { project_id: 'project-1', order: ['v2', 'v1'] },
    ]);
    expect(cards(h.value).map((c) => c.props.visual.id)).toEqual(['v2', 'v1']);
  });
});
