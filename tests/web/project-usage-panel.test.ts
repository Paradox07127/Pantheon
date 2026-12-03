import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LandingRecord, RoleUsage, SessionRole } from '@pantheon/domain';
import type { ProjectUsageDaily } from '@pantheon/protocol';
import { ViewToggle } from '@/components/ChartParts';
import { mount, nodes, text, unmountAll } from './web-hook-host.js';

const mock = vi.hoisted(() => ({
  roles: { read: null, error: null, loading: false } as any,
  daily: { read: null, error: null, loading: false } as any,
  landings: { read: null, error: null, loading: false } as any,
}));
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true, useId: 'usage' }),
);
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
vi.mock('@/data/project-usage', () => ({
  useRoleUsage: () => ({ ...mock.roles, reload() {} }),
  useDailyUsage: () => ({ ...mock.daily, reload() {} }),
}));
vi.mock('@/data/plan-history', () => ({
  useLandingRecords: () => ({ ...mock.landings, reload() {} }),
}));
import {
  Change,
  DailyChart,
  KpiTiles,
  RoleBars,
  UsageBody,
  UsagePanel,
  UsageTable,
  USAGE_DAYS,
} from '@/screens/project/UsagePanel';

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

/** Days ending 2026-11-26, each with every role, the given ones used; index 0 is the oldest. */
const daily = (used: Record<number, RoleUsage[]>, length = USAGE_DAYS): ProjectUsageDaily => ({
  days: Array.from({ length }, (_, i) => ({
    date: new Date(Date.UTC(2026, 10, 27 - length + i)).toISOString().slice(0, 10),
    roles: ALL.map((name) => used[i]?.find((r) => r.role === name) ?? role(name, { sessions: 0 })),
  })),
});

const landing = (state: LandingRecord['state'], date: string): LandingRecord =>
  ({ state, ended_at: new Date(`${date}T12:00:00`).getTime() }) as LandingRecord;

const storage = new Map<string, string>();

beforeEach(() => {
  mock.roles = { read: null, error: null, loading: false };
  mock.daily = { read: null, error: null, loading: false };
  mock.landings = { read: null, error: null, loading: false };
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

describe('the usage figures', () => {
  const tiles = () => {
    const tree = mount(() => KpiTiles({ projectId: 'alpha' }) as ReactElement).value;
    return nodes(tree)
      .filter((n) => typeof n.type === 'function' && n.type.name === 'Metric')
      .map((n) => {
        const change = nodes(n.props.children).find((c) => c.type === Change);
        const drawn = change ? (Change(change.props) as ReactElement<any> | null) : null;
        return {
          label: n.props.label as string,
          text: n.props.text as string,
          note: n.props.note as string | undefined,
          change: drawn ? `${drawn.props['aria-label']}|${text(drawn)}` : null,
        };
      });
  };
  const tile = (label: string) => tiles().find((m) => m.label === label)!;
  const used = (input: number, output: number, cached: number | null = null) => [
    role('user', { input_tokens: input, output_tokens: output, cached_input_tokens: cached }),
  ];

  it.each([
    [
      'grew against the days before',
      { 0: used(1000, 0), 20: used(1000, 500) },
      28,
      '比上一时段多 50%|50%',
    ],
    [
      'shrank against the days before',
      { 0: used(2000, 0), 27: used(1000, 0) },
      28,
      '比上一时段少 50%|50%',
    ],
    ['matched the days before', { 3: used(1000, 0), 14: used(1000, 0) }, 28, '与上一时段持平|0%'],
    ['had nothing in the days before', { 20: used(1000, 0) }, 28, null],
    ['has no days before', { 5: used(1000, 0) }, 14, null],
  ])('shows the token change when the period %s', (_, rows, length, change) => {
    mock.daily.read = daily(rows, length);
    expect(tile('本期 token').change).toBe(change);
  });

  it('shows no token figure before the daily read lands', () => {
    expect(tile('本期 token')).toMatchObject({ text: '—', change: null });
  });

  it.each([
    ['every row reports no cache', { 20: used(1000, 0), 21: used(3000, 0) }, '—'],
    ['some rows report a cache', { 20: used(1000, 0, 600), 21: used(4000, 0) }, '60%'],
    ['only the days before report a cache', { 2: used(1000, 0, 600), 21: used(4000, 0) }, '—'],
  ])('shows the cache hits when %s', (_, rows, shown) => {
    mock.daily.read = daily(rows, 28);
    expect(tile('缓存命中').text).toBe(shown);
  });

  it.each([
    ['nothing landed', [], '—', undefined],
    [
      'only blocked runs and landings before the period',
      [landing('blocked', '2026-11-20'), landing('landed', '2026-11-01')],
      '—',
      undefined,
    ],
    [
      'two landings in the period',
      [
        landing('landed', '2026-11-13'),
        landing('landed', '2026-11-25'),
        landing('no_changes', '2026-11-25'),
      ],
      '4k',
      '共 2 次落地',
    ],
  ])('shows the tokens per landing when %s', (_, landings, shown, note) => {
    mock.daily.read = daily({ 20: used(6000, 2000) }, 28);
    mock.landings.read = { landings };
    expect(tile('每次落地的 token')).toMatchObject({ text: shown, note });
  });
});

describe('the daily usage table', () => {
  it('shows the same numbers for a day as the chart does', () => {
    mock.roles.read = [];
    mock.daily.read = daily(
      {
        16: [role('conductor', { input_tokens: 9000, output_tokens: 1000 })],
        26: [
          role('user', { input_tokens: 2500, output_tokens: 500 }),
          role('spawned', { input_tokens: 700, output_tokens: 100 }),
        ],
      },
      28,
    );
    const h = mount(() => UsageBody({ projectId: 'alpha' }) as ReactElement);
    const chart = nodes(h.value).find((n) => n.type === DailyChart)!;
    const drawn = mount(() => DailyChart(chart.props) as ReactElement);
    nodes(drawn.value)
      .find((n) => typeof n.props.ref === 'function')!
      .props.ref({ clientWidth: 640, clientHeight: 200 });
    drawn.render();
    const day = nodes(drawn.value).find((n) => n.props['data-day'] === '2026-11-25')!;
    expect(day.props['aria-label']).toBe(
      '2026-11-25：你开的会话 3k，主 agent 起的会话 800，合计 4k',
    );

    nodes(h.value)
      .find((n) => n.type === ViewToggle)!
      .props.onToggle();
    h.render();
    expect(nodes(h.value).some((n) => n.type === DailyChart)).toBe(false);
    const table = nodes(h.value).find((n) => n.type === UsageTable)!;
    const rows = nodes(UsageTable(table.props) as ReactElement)
      .filter((n) => n.type === 'tr')
      .map((r) =>
        nodes(r.props.children)
          .filter((c) => c.type === 'th' || c.type === 'td')
          .map(text),
      );
    expect(rows).toHaveLength(USAGE_DAYS + 1);
    expect(rows[0]).toEqual(['日期', '你开的会话', '主 agent', '主 agent 起的会话', '合计']);
    expect(rows.find((cells) => cells[0] === '2026-11-25')).toEqual([
      '2026-11-25',
      '3k',
      '0',
      '800',
      '4k',
    ]);
  });
});
