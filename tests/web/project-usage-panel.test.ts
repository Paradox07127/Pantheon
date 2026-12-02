import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RoleUsage, SessionRole } from '@pantheon/domain';
import type { ProjectUsageDaily } from '@pantheon/protocol';
import { mount, nodes, text, unmountAll } from './web-hook-host.js';

const mock = vi.hoisted(() => ({
  board: {} as any,
  queries: [] as { method: string; kinds?: ReadonlySet<string> }[],
  answers: {} as Record<string, { read: unknown; error: string | null }>,
  roles: { read: null, error: null, loading: false } as any,
  daily: { read: null, error: null, loading: false } as any,
}));
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
vi.mock('@/data/board', async (actual) => ({
  ...(await actual<object>()),
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/data/project-read', async (actual) => ({
  ...(await actual<object>()),
  useProjectQuery: (
    method: string,
    _projectId: string | null,
    _valid: unknown,
    _extra: unknown,
    options?: { kinds?: ReadonlySet<string> },
  ) => {
    mock.queries.push({ method, kinds: options?.kinds });
    const answer = mock.answers[method] ?? { read: null, error: null };
    return { ...answer, loading: false, unavailable: false, stale: false, reload() {} };
  },
}));
vi.mock('@/data/project-usage', () => ({
  useRoleUsage: () => ({ ...mock.roles, reload() {} }),
  useDailyUsage: () => ({ ...mock.daily, reload() {} }),
}));
vi.mock('@/data/project-plan', () => ({
  useProjectPlan: () => ({ read: null, error: null, loading: false, reload() {} }),
}));
vi.mock('@/data/projects-summary', () => ({
  useProjectsSummary: () => ({ data: [], loading: false, error: null }),
}));
import { RoleBars, UsageBody, UsagePanel, USAGE_DAYS } from '@/screens/project/UsagePanel';

const role = (name: SessionRole, extra: Partial<RoleUsage> = {}): RoleUsage => ({
  role: name,
  sessions: 1,
  turns: 0,
  tool_calls: 0,
  input_tokens: 0,
  cached_input_tokens: null,
  output_tokens: 0,
  turn_ms: 0,
  turns_without_usage: 0,
  ...extra,
});

const ALL: SessionRole[] = ['baseline', 'conductor', 'reviewer', 'spawned', 'story', 'user'];

/** 14 days, each with every role, the given ones used. */
const daily = (used: Record<number, RoleUsage[]>): ProjectUsageDaily => ({
  days: Array.from({ length: USAGE_DAYS }, (_, i) => ({
    date: `2026-11-${String(13 + i).padStart(2, '0')}`,
    roles: ALL.map((name) => used[i]?.find((r) => r.role === name) ?? role(name, { sessions: 0 })),
  })),
});

const storage = new Map<string, string>();

beforeEach(() => {
  mock.board = {
    board: { cursor: 1, projects: [], sessions: [], workspaces: [], session_turns: [] },
    events: [],
    reads: {},
    status: { state: 'live' },
    resync: 0,
  };
  mock.queries = [];
  // Read, with no resident: the main agent is the one active last.
  mock.answers = {
    'project.resident': {
      read: {
        session_id: null,
        since: null,
        turns: { pantheon: 0, user: 0 },
        budget: null,
        wakes: [],
      },
      error: null,
    },
  };
  mock.roles = { read: null, error: null, loading: false };
  mock.daily = { read: null, error: null, loading: false };
  storage.clear();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('the usage section', () => {
  const root = (tree: unknown) =>
    nodes(tree as ReactElement).find((n) => n.props.onOpenChange !== undefined)!;

  it('starts folded, opens to its two blocks and keeps that per project', () => {
    const h = mount(() => UsagePanel({ projectId: 'alpha' }) as ReactElement);
    expect(root(h.value).props.open).toBe(false);
    root(h.value).props.onOpenChange(true);
    h.render();
    expect(root(h.value).props.open).toBe(true);
    const body = nodes(h.value).find((n) => n.type === UsageBody);
    expect(body?.props.projectId).toBe('alpha');
    expect(
      root(mount(() => UsagePanel({ projectId: 'alpha' }) as ReactElement).value).props.open,
    ).toBe(true);
    expect(
      root(mount(() => UsagePanel({ projectId: 'beta' }) as ReactElement).value).props.open,
    ).toBe(false);
  });

  const blocks = () => {
    const h = mount(() => UsageBody({ projectId: 'alpha' }) as ReactElement);
    return {
      h,
      sections: nodes(h.value)
        .filter((n) => n.type === 'section')
        .map((n) => n.props['aria-label']),
    };
  };

  it('draws one bar per role with the tokens project.usage.read gives', () => {
    const rows = [
      role('user', { input_tokens: 1200, cached_input_tokens: 800, output_tokens: 300 }),
      role('conductor', { input_tokens: 40_000, output_tokens: 2000 }),
      role('spawned', { input_tokens: 9000, output_tokens: 1000, turns: 4 }),
    ];
    mock.roles.read = rows;
    mock.daily.read = daily({});
    expect(nodes(blocks().h.value).find((n) => n.type === RoleBars)?.props.rows).toBe(rows);
    const bars = mount(() => RoleBars({ rows }) as ReactElement).value;
    const shown = nodes(bars)
      .filter((n) => n.props.className === 'pj-ur')
      .map((row) => text(row));
    expect(shown).toEqual(['主 agent42k', '主 agent 起的会话10k', '你开的会话2k']);
    const labels = nodes(bars)
      .filter((n) => n.props.role === 'img')
      .map((n) => n.props['aria-label']);
    expect(labels[0]).toContain('输入 40k');
    expect(labels[0]).toContain('缓存 未报告');
    expect(labels[2]).toContain('缓存 800');
  });
});
