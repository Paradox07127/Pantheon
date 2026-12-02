import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { type HookHost, mount as host, nodes, text, unmountAll } from './web-hook-host.js';
import { zh } from './i18n-setup.js';
const mock = vi.hoisted(() => ({ board: {} as any, shell: {} as any }));
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({
  useShell: Object.assign((selector: any) => selector(mock.shell), {
    getState: () => mock.shell,
  }),
}));
vi.mock('@/data/facts-read', async (actual) => ({
  ...(await actual<object>()),
  useFactsRead: () => ({ read: null, error: null, loading: false, reload() {} }),
}));
vi.mock('@/data/logs', async (actual) => ({
  ...(await actual<object>()),
  useEventHistory: () => ({ events: [], error: null, reload() {} }),
}));
import { useMemoryView } from '@/data/memory-view';
import { MemoryDelivery, MemoryUsed } from '@/screens/sessions/MemoryUsed';

let answers: Record<string, unknown>;
let asked: { method: string; params: Record<string, string> }[];
async function mount<T>(body: () => T) {
  const h = host(body);
  await h.flush();
  return h;
}

beforeEach(() => {
  answers = {};
  asked = [];
  mock.board = {
    board: { sessions: [], session_turns: [], projects: [], workspaces: [], cursor: 1 },
    events: [],
    status: { state: 'live' },
    resync: 0,
    refresh() {},
  };
  mock.shell = { setMemoryTab: vi.fn(), setScreen: vi.fn() };
  useMemoryView.getState().select(null);
  vi.stubGlobal('window', {
    pantheon: {
      query: vi.fn(async (method: string, params: Record<string, string>) => {
        asked.push({ method, params });
        return { ok: true, value: answers[method] };
      }),
      command: vi.fn(async () => ({ ok: true, value: {} })),
    },
    addEventListener() {},
    removeEventListener() {},
  });
  vi.stubGlobal('document', { activeElement: null });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

const entry = (id: string, kind: string, title: string, version?: number) => ({
  id,
  key: `key-${id}`,
  title,
  kind,
  state: 'active',
  ...(version !== undefined && { version }),
});

const rows = (tree: unknown) =>
  nodes(tree as any).filter((n) => n.type === 'button') as ReactElement<any>[];

const open = async (h: HookHost<any>) => {
  nodes(h.value)
    .find((n) => typeof n.props.onOpenChange === 'function')!
    .props.onOpenChange(true);
  await h.flush();
};

describe('memory used in a turn', () => {
  // The query cache outlives a test, so each test reads its own turn.

  it('opens the memory entries with the clicked entry selected', async () => {
    answers['memory.turn'] = { items: [entry('memory-d', 'report', 'Load test results', 2)] };
    const h = await mount(() =>
      MemoryUsed({ sessionId: 'session-a', turnId: 'turn-open', count: 1 }),
    );
    await open(h);
    rows(h.value)[0]!.props.onClick();
    expect(mock.shell.setMemoryTab).toHaveBeenCalledWith('entries');
    expect(useMemoryView.getState().selectedId).toBe('memory-d');
    expect(mock.shell.setScreen).toHaveBeenCalledWith('memory');
  });
});

describe('memory delivery in the session header', () => {
  const directory = (delivery: { delivered: boolean; stale: boolean }, active = 2) => ({
    epoch: 1,
    records: [],
    signature: 's',
    total: active,
    index_pending: 0,
    facets: { tags: [] },
    budget: { used_bytes: 0, limit_bytes: 1 },
    counts: { active, draft: 0, archived: 0 },
    jobs: [],
    sessions: [
      { id: 'session-a', prepared: false, memory_tool: true, ...delivery },
      { id: 'session-b', delivered: false, prepared: false, memory_tool: true, stale: false },
    ],
    document_ready: false,
  });
  const chip = async (projectId: string) =>
    (await mount(() => MemoryDelivery({ projectId, sessionId: 'session-a' }))).value;

  it('marks a session that has the current memory as delivered', async () => {
    answers['memory.read'] = directory({ delivered: true, stale: false });
    const button = await chip('project-ok');
    expect(text(button)).toBe(zh('sessions.memory.delivered'));
    expect(nodes(button)[1]!.props['data-state']).toBe('ok');
    button!.props.onClick();
    expect(mock.shell.setMemoryTab).toHaveBeenCalledWith('entries');
    expect(mock.shell.setScreen).toHaveBeenCalledWith('memory');
  });
});
