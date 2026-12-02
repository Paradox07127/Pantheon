import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
import type { MemoryGraph } from '@pantheon/domain';
import { HookHost, named, nodes, unmountAll, mount as mountHost } from './web-hook-host.js';
import { useBoard } from '@/data/board';
import { useMemoryView } from '@/data/memory-view';
import { GraphTopControls, MemoryGraphView } from '@/screens/memory/MemoryGraphView';
import { useShell } from '@/store';

const graph = (extra: Partial<MemoryGraph> = {}): MemoryGraph => ({
  nodes: [
    { id: 'm1', label: 'Refund dedupe', kind: 'decision', state: 'active', memory_id: 'm1' },
    {
      id: 'm2',
      label: 'Refund replay test',
      kind: 'report',
      state: 'active',
      memory_id: 'm2',
    },
    { id: 'm3', label: 'Channel retry', kind: 'note', state: 'draft', memory_id: 'm3' },
    { id: 'm4', label: 'Lone report', kind: 'report', state: 'archived', memory_id: 'm4' },
    { id: 'source:a', label: 'refund.ts', kind: 'source', source_kind: 'file', uri: 'refund.ts' },
  ],
  edges: [
    { id: 'e1', from: 'm2', to: 'm1', kind: 'depends_on' },
    { id: 'e2', from: 'm1', to: 'source:a', kind: 'source' },
  ],
  signature: 's'.repeat(64),
  total: 5,
  truncated: false,
  depth: 1,
  ...extra,
});

type Answer =
  { ok: true; value: unknown } | { ok: false; error: { code: string; message: string } };
let answer: () => Answer;
let query: ReturnType<typeof vi.fn>;
const listeners = new Map<string, Set<(e: any) => void>>();
// The query cache outlives a test, so each test reads its own project.
let projectId = '';
let projects = 0;

beforeEach(() => {
  projectId = `graph-${++projects}`;
  answer = () => ({ ok: true, value: graph() });
  query = vi.fn(async (method: string) =>
    method === 'memory.graph' ? answer() : { ok: true, value: null },
  );
  listeners.clear();
  vi.stubGlobal('window', {
    pantheon: { query, command: vi.fn(async () => ({ ok: true, value: {} })) },
    addEventListener: (type: string, fn: (e: any) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (e: any) => void) => listeners.get(type)?.delete(fn),
  });
  useBoard.setState({
    board: { cursor: 1, projects: [], sessions: [], session_turns: [], workspaces: [] } as any,
    events: [],
    status: { state: 'live' } as any,
    resync: 0,
    refresh() {},
  });
  useShell.setState({ screen: 'memory', memoryTab: 'graph' });
  useMemoryView.setState({
    selectedId: null,
    graphNode: null,
    query: '',
    hiddenKinds: [],
    showTags: false,
    depth: 1,
  });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

async function mount(body: () => unknown) {
  const h = mountHost<any>(body);
  await h.flush();
  return h;
}
const view = () => mount(() => MemoryGraphView({ projectId }));
const controls = () => mount(() => GraphTopControls({ projectId }));
async function rerender(h: HookHost<any>) {
  h.render();
  await h.flush();
  h.render();
  await h.flush();
}
const reads = () =>
  query.mock.calls.filter(([method]) => method === 'memory.graph').map(([, params]) => params);
const has = (h: HookHost<any>, name: string) =>
  nodes(h.value).some((n) => typeof n.type === 'function' && n.type.name === name);
const canvas = (h: HookHost<any>) => named(h.value, 'GraphCanvas');
const drawn = (h: HookHost<any>) =>
  canvas(h).props.layout.nodes.map((n: { id: string }) => n.id) as string[];
const toggle = (h: HookHost<any>) =>
  nodes(h.value).find((n) => n.type === 'input' && n.props.role === 'switch')!;

describe('memory graph tab', () => {
  it('reads the whole project on entry, every state, up to 80 nodes, tags as the switch says', async () => {
    const h = await view();
    expect(reads()).toEqual([
      { project_id: projectId, state: 'all', max_nodes: '80', include_tags: 'false' },
    ]);
    expect(drawn(h)).toEqual(expect.arrayContaining(['m1', 'm2', 'm3', 'm4', 'source:a']));
    const legend = named(h.value, 'GraphLegend').props;
    expect(legend).toMatchObject({ shown: 5, total: 5, truncated: false, focused: null });
    const top = await controls();
    toggle(top).props.onChange({ target: { checked: true } });
    await rerender(h);
    expect(reads().at(-1)).toEqual({
      project_id: projectId,
      state: 'all',
      max_nodes: '80',
      include_tags: 'true',
    });
  });

  it('opens the details column for a clicked node, and Open entry goes to the entries tab with it', async () => {
    const h = await view();
    expect(has(h, 'GraphDetail')).toBe(false);
    canvas(h).props.onSelect('m1');
    await rerender(h);
    const detail = named(h.value, 'GraphDetail');
    expect(detail.props).toMatchObject({ projectId, memoryId: 'm1' });
    expect(h.value.props['data-detail']).toBe('');
    detail.props.onFocus('m2');
    await rerender(h);
    expect(named(h.value, 'GraphDetail').props.memoryId).toBe('m2');
    useMemoryView.setState({ selectedId: null });
    named(h.value, 'GraphDetail').props.onOpenEntry('m2');
    expect(useMemoryView.getState().selectedId).toBe('m2');
    expect(useShell.getState().memoryTab).toBe('entries');
    useShell.setState({ memoryTab: 'graph' });
    named(h.value, 'GraphDetail').props.onClose();
    await rerender(h);
    expect(useMemoryView.getState().selectedId).toBeNull();
    expect(has(h, 'GraphDetail')).toBe(false);
  });
});
