import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChangeRow,
  PlanItemView,
  ProjectPlanView,
  WorkbenchSession,
} from '@pantheon/protocol';
import { mount, nodes, text, unmountAll } from './web-hook-host.js';

vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
vi.mock('@/data/session-thread', () => ({
  useSessionThread: () => ({ data: null, loading: false, error: null, reload() {} }),
}));
import { PlanList, PlanRow } from '@/screens/project/PlanList';
import { planGroups, planReason, type ShownPlanItem } from '@/screens/project/project-model';
import { useShell } from '@/store';

type Plan = NonNullable<ProjectPlanView['plan']>;

const change = (
  sessionId: string,
  status: ChangeRow['status'],
  extra: Partial<ChangeRow> = {},
): ChangeRow => ({
  id: `session:${sessionId}`,
  kind: 'session',
  title: `change of ${sessionId}`,
  runtime: 'codex',
  status,
  gate: { state: 'none' },
  updated_at: '2026-11-26T09:00:00.000Z',
  ...extra,
});

const item = (id: string, extra: Partial<PlanItemView> = {}): ShownPlanItem =>
  ({
    id,
    title: `Title of ${id}`,
    stage: 'plan',
    status: 'not_started',
    gate_runs: [],
    // The view names the session of its change row.
    ...(extra.change ? { session_id: extra.change.id.replace('session:', '') } : {}),
    ...extra,
  }) as ShownPlanItem;

const plan = (items: PlanItemView[], extra: Partial<Plan> = {}): Plan => ({
  session_id: 'lead',
  conductor_open: true,
  revision: 4,
  updated_at: '2026-11-26T09:00:00.000Z',
  milestones: [
    { id: 'signatures', title: 'Signature checks', state: 'open' },
    { id: 'audit', title: 'Audit log', state: 'open' },
    { id: 'unused', title: 'Nothing left in it', state: 'open' },
  ],
  items,
  ...extra,
});

const listed = (id: string, extra: Partial<WorkbenchSession> = {}): WorkbenchSession =>
  ({ id, title: `session ${id}`, state: 'waiting', ...extra }) as WorkbenchSession;

const call = (node: ReactElement<any>) =>
  (node.type as (props: unknown) => ReactElement)(node.props);
const rendered = (tree: unknown, component: unknown) =>
  nodes(tree as ReactElement)
    .filter((n) => n.type === component)
    .map(call);
beforeEach(() => useShell.setState({ screen: 'project', sessionId: null }));
afterEach(() => unmountAll());

describe('plan groups', () => {
  const items = [
    item('loose-first'),
    item('audit-schema', { milestone: 'audit', stage: 'write', status: 'running' }),
    item('compare-helper', { milestone: 'signatures', stage: 'landed', status: 'merged' }),
    item('stale-timestamps', { milestone: 'signatures', stage: 'checks', status: 'failed' }),
    item('given-up', { milestone: 'signatures', stage: 'dropped', dropped: true }),
    item('only-dropped', { milestone: 'unused', stage: 'dropped', dropped: true }),
    item('loose-second'),
  ];

  it('groups by milestone in the plan order, the items outside milestones last, without dropped items or empty groups', () => {
    expect(planGroups(plan(items)).map((g) => [g.title, g.items.map((i) => i.id)])).toEqual([
      ['Signature checks', ['compare-helper', 'stale-timestamps']],
      ['Audit log', ['audit-schema']],
      ['其他', ['loose-first', 'loose-second']],
    ]);
  });
});

describe('the reason under a plan item', () => {
  const upstream = item('upstream', { title: 'Migrate the secrets table', stage: 'write' });
  const schema = item('schema', { title: 'Design the schema', stage: 'review' });
  const landed = item('landed', { title: 'Already in', stage: 'landed', status: 'merged' });
  const all = [upstream, schema, landed];
  const sessions = [
    listed('asking', {
      recap: { headline: 'Migrating', happened: '', needs_you: 'Run the staging migration', at: 1 },
    }),
    listed('silent'),
  ];

  it.each([
    [
      'a failure the main agent knows of',
      item('x', {
        failure: {
          reason: 'webhook.rejects_stale failed twice',
          at: 't',
          handled_by: 'main_agent',
        },
      }),
      {
        kind: 'failure',
        text: 'webhook.rejects_stale failed twice',
        handledBy: 'main_agent',
      },
    ],
    [
      'a failure left to you, stuck as well',
      item('x', {
        failure: { reason: 'Lint failed', at: 't', handled_by: 'you' },
        stuck_since: '2026-11-26T08:00:00.000Z',
      }),
      {
        kind: 'failure',
        text: 'Lint failed',
        handledBy: 'you',
        stuckSince: '2026-11-26T08:00:00.000Z',
      },
    ],
    [
      'only stuck',
      item('x', { stuck_since: '2026-11-26T08:00:00.000Z', stage: 'write', status: 'running' }),
      { kind: 'stuck', stuckSince: '2026-11-26T08:00:00.000Z' },
    ],
    [
      'waiting on you with what the session asks',
      item('x', { stage: 'write', status: 'needs_you', change: change('asking', 'needs_you') }),
      { kind: 'needs_you', text: 'Run the staging migration', sessionId: 'asking' },
    ],
    [
      'waiting on you without a recap',
      item('x', { stage: 'write', status: 'needs_you', change: change('silent', 'needs_you') }),
      { kind: 'needs_you', text: '等你处理', sessionId: 'silent' },
    ],
    [
      'not started behind one item',
      item('x', { depends_on: ['upstream', 'landed'] }),
      { kind: 'waiting', text: '等 Migrate the secrets table 落地' },
    ],
    [
      'not started behind two items',
      item('x', { depends_on: ['upstream', 'schema'] }),
      { kind: 'waiting', text: '等 Migrate the secrets table、Design the schema 落地' },
    ],
  ] as const)('%s', (_name, shown, expected) => {
    expect(planReason(shown, all, sessions)).toEqual(expected);
  });
});

describe('the plan list', () => {
  const onSelect = vi.fn();
  beforeEach(() => onSelect.mockClear());
  const list = (shown: Plan | null, sessions: WorkbenchSession[] = []) =>
    mount(() => PlanList({ plan: shown, sessions, selected: null, onSelect }) as ReactElement);

  it('selects the item of a row from its title or the row, a row without a session too', () => {
    const h = list(
      plan([
        item('running', { stage: 'write', status: 'running', change: change('worker', 'running') }),
        item('queued'),
      ]),
    );
    const rows = rendered(h.value, PlanRow);
    const buttons = rows.map((row) => nodes(row).filter((n) => n.type === 'button'));
    expect(buttons.map((found) => text(found[0]))).toEqual(['Title of running', 'Title of queued']);
    buttons[0]![0]!.props.onClick();
    expect(onSelect).toHaveBeenLastCalledWith('running');
    (rows[1] as ReactElement<{ onClick: () => void }>).props.onClick();
    expect(onSelect).toHaveBeenLastCalledWith('queued');
    expect(useShell.getState()).toMatchObject({ screen: 'project', sessionId: null });
  });
});
