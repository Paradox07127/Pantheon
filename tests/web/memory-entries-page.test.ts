import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
import type { MemoryDirectory, MemoryItem, MemorySummary } from '@pantheon/domain';
import { HookHost, named, nodes, unmountAll, mount as mountHost } from './web-hook-host.js';
import { useBoard } from '@/data/board';
import { useMemoryView } from '@/data/memory-view';
import { EntriesPage } from '@/screens/memory/EntriesPage';
import { useShell } from '@/store';

const summary = (id: string, extra: Partial<MemorySummary> = {}): MemorySummary => ({
  id,
  revision: 1,
  key: `key-${id}`,
  title: `Title ${id}`,
  summary: `Summary ${id}`,
  tags: [],
  kind: 'decision',
  state: 'active',
  authority: 'user',
  created_at: 1,
  indexed: true,
  bytes: 10,
  ...extra,
});

const directory = (extra: Partial<MemoryDirectory> = {}): MemoryDirectory => ({
  epoch: 3,
  records: [summary('r1'), summary('r2')],
  signature: 's'.repeat(64),
  total: 2,
  index_pending: 0,
  facets: {
    tags: [{ tag: 'webhook', count: 2 }],
  },
  budget: { used_bytes: 0, limit_bytes: 12000 },
  counts: { active: 2, draft: 1, archived: 0 },
  jobs: [],
  sessions: [
    {
      id: 'sess',
      title: 'Idempotency',
      delivered: true,
      prepared: true,
      memory_tool: true,
      stale: false,
    },
  ],
  document_ready: true,
  ...extra,
});

const item = (id: string, extra: Partial<MemoryItem> = {}): MemoryItem => ({
  id,
  revision: 1,
  project_id: 'p',
  key: `key-${id}`,
  title: `Title ${id}`,
  kind: 'decision',
  state: 'active',
  authority: 'user',
  author: 'user',
  body_hash: 'h',
  dependencies: [],
  based_on: 's'.repeat(64),
  created_at: 1,
  committed_at: 1,
  text: 'body',
  ...extra,
});

type Answer =
  { ok: true; value: unknown } | { ok: false; error: { code: string; message: string } };
let pages: (params: Record<string, string>) => Answer;
let items: Record<string, MemoryItem>;
let commands: Record<string, Answer>;
let query: ReturnType<typeof vi.fn>;
let command: ReturnType<typeof vi.fn>;
const listeners = new Map<string, Set<(e: any) => void>>();
// The query cache outlives a test, so each test reads its own project.
let projectId = '';
let projects = 0;

beforeEach(() => {
  projectId = `entries-${++projects}`;
  pages = () => ({ ok: true, value: directory() });
  items = { r1: item('r1'), r2: item('r2') };
  commands = {};
  query = vi.fn(async (method: string, params: Record<string, string>) =>
    method === 'memory.read'
      ? pages(params)
      : method === 'memory.item'
        ? { ok: true, value: items[params.memory_id!] }
        : { ok: true, value: null },
  );
  command = vi.fn(async (c: { type: string }) =>
    c.type === 'memory.history'
      ? { ok: true, value: { items: Object.values(items) } }
      : c.type === 'memory.related'
        ? { ok: true, value: { items: [] } }
        : (commands[c.type] ?? { ok: true, value: {} }),
  );
  listeners.clear();
  vi.stubGlobal('window', {
    pantheon: { query, command },
    addEventListener: (type: string, fn: (e: any) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (e: any) => void) => listeners.get(type)?.delete(fn),
  });
  useBoard.setState({
    board: {
      cursor: 1,
      projects: [],
      sessions: [{ id: 'sess', runtime: 'codex', title: 'Idempotency' }],
      session_turns: [],
      workspaces: [],
    } as any,
    events: [],
    status: { state: 'live' } as any,
    resync: 0,
    refresh() {},
  });
  useShell.setState({ screen: 'memory', memoryTab: 'entries' });
  useMemoryView.setState({ selectedId: null, query: '' });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

async function mount() {
  const h = mountHost(() => EntriesPage({ projectId }));
  await h.flush();
  return h;
}
async function rerender(h: HookHost<any>) {
  h.render();
  await h.flush();
  h.render();
  await h.flush();
}
const press = (key: string, target: unknown = { tagName: 'DIV' }) => {
  for (const fn of listeners.get('keydown') ?? [])
    fn({ key, target, preventDefault() {}, defaultPrevented: false, isComposing: false });
};
const reads = () =>
  query.mock.calls.filter(([method]) => method === 'memory.read').map(([, params]) => params);
const list = (h: HookHost<any>) => named(h.value, 'EntryList');
const has = (h: HookHost<any>, name: string) =>
  nodes(h.value).some((n) => typeof n.type === 'function' && n.type.name === name);

describe('memory entries page', () => {
  it('reads the directory again with the new conditions when a filter or the search changes', async () => {
    const h = await mount();
    expect(reads().at(-1)).toEqual({ project_id: projectId, state: 'active', limit: '20' });
    named(h.value, 'EntriesBar').props.onChange({
      state: 'draft',
      kind: 'decision',
      tag: ['webhook'],
    });
    await rerender(h);
    expect(reads().at(-1)).toEqual({
      project_id: projectId,
      state: 'draft',
      kind: 'decision',
      tag: ['webhook'],
      limit: '20',
    });
    useMemoryView.getState().setQuery('idem ');
    await rerender(h);
    expect(reads().at(-1)).toMatchObject({ state: 'draft', q: 'idem' });
  });

  it('opens the details column for a selection with its versions and relations, and Esc closes it', async () => {
    const h = await mount();
    expect(has(h, 'EntryDetail')).toBe(false);
    list(h).props.onSelect('r1');
    await rerender(h);
    expect(named(h.value, 'EntryDetail').props.item.id).toBe('r1');
    expect(h.value.props['data-detail']).toBe('');
    const sent = command.mock.calls.map(([c]) => [c.type, c.input]);
    expect(sent).toContainEqual(['memory.history', { project_id: projectId, key: 'key-r1' }]);
    expect(sent).toContainEqual([
      'memory.related',
      { project_id: projectId, memory_id: 'r1', state: 'all', relation: 'dependency', limit: 30 },
    ]);
    expect(sent).toContainEqual([
      'memory.related',
      { project_id: projectId, memory_id: 'r1', state: 'all', relation: 'dependent', limit: 30 },
    ]);
    press('Escape');
    await rerender(h);
    expect(useMemoryView.getState().selectedId).toBeNull();
    expect(has(h, 'EntryDetail')).toBe(false);
    expect(h.value.props['data-detail']).toBeUndefined();
  });
});
