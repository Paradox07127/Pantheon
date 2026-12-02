import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanItemView, ProjectPlanView, WorkbenchSession } from '@pantheon/protocol';
import { HookHost, find, mount, nodes, unmountAll } from './web-hook-host.js';

const mock = vi.hoisted(() => ({
  plan: { read: null, error: null, loading: false, unavailable: false, stale: false } as any,
}));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
vi.mock('@/data/project-plan', () => ({
  useProjectPlan: () => ({ ...mock.plan, reload() {} }),
}));
vi.mock('@/data/project-resident', () => ({
  // Read, with no resident: the main agent is the one active last.
  useProjectResident: () => ({
    read: {
      session_id: null,
      since: null,
      turns: { pantheon: 0, user: 0 },
      budget: null,
      wakes: [],
    },
    error: null,
    loading: false,
    reload() {},
  }),
}));
vi.mock('@/data/projects-summary', () => ({
  useProjectsSummary: () => ({ data: [], loading: false, error: null }),
}));
vi.mock('@/data/project-overlap', () => ({
  useProjectOverlap: () => ({ read: null, error: null, reload() {} }),
}));
const xy = vi.hoisted(() => ({
  ReactFlow: function ReactFlow() {
    return null;
  },
  MiniMap: function MiniMap() {
    return null;
  },
  Background: function Background() {
    return null;
  },
  Handle: function Handle() {
    return null;
  },
  BackgroundVariant: { Dots: 'dots' },
  Position: { Left: 'left', Right: 'right', Top: 'top', Bottom: 'bottom' },
}));
vi.mock('../../apps/web/node_modules/@xyflow/react/dist/esm/index.mjs', () => xy);
vi.mock('../../apps/web/node_modules/@xyflow/react/dist/esm/index.js', () => xy);
import { GraphDiagram } from '@/components/visual/GraphDiagram';
import { ItemInspector } from '@/screens/project/ItemInspector';
import { hasDependencies } from '@/screens/project/plan-flow';
import { PlanList } from '@/screens/project/PlanList';
import { ProjectScreen } from '@/screens/project/ProjectScreen';
import { zh, zhf } from './i18n-setup.js';

type Plan = NonNullable<ProjectPlanView['plan']>;

const item = (id: string, extra: Partial<PlanItemView> = {}): PlanItemView => ({
  id,
  title: `Title of ${id}`,
  stage: 'plan',
  status: 'not_started',
  gate_runs: [],
  ...extra,
});

const plan = (items: PlanItemView[]): Plan => ({
  session_id: 'lead',
  conductor_open: true,
  revision: 4,
  updated_at: '2026-11-26T09:00:00.000Z',
  milestones: [
    { id: 'signatures', title: 'Signature checks' },
    { id: 'audit', title: 'Audit log' },
  ],
  items,
});

const landed = item('helper', { stage: 'landed', status: 'merged', milestone: 'signatures' });
const writing = item('schema', { stage: 'write', status: 'running', milestone: 'audit' });
const dropped = item('draft', { stage: 'dropped', dropped: true });

describe('the plan as a graph', () => {
  it.each([
    ['offers no graph when no item depends on another', [landed, writing], false],
    [
      'offers the graph when one item depends on another',
      [landed, item('x', { depends_on: ['helper'] })],
      true,
    ],
    [
      'offers no graph when the only dependency is on a dropped item',
      [dropped, item('x', { depends_on: ['draft'] })],
      false,
    ],
    [
      'offers no graph when the only dependency is on an unknown item',
      [item('x', { depends_on: ['gone'] })],
      false,
    ],
    [
      'offers no graph when only a dropped item has a dependency',
      [landed, item('y', { stage: 'dropped', dropped: true, depends_on: ['helper'] })],
      false,
    ],
  ] as const)('%s', (_name, items, offered) => {
    expect(hasDependencies(plan([...items]))).toBe(offered);
  });
});

describe('the list or flow switch', () => {
  const stored = new Map<string, string>();
  const hosts: HookHost<any>[] = [];
  beforeEach(() => {
    stored.clear();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    });
  });
  afterEach(() => {
    hosts.splice(0).forEach((h) => h.unmount());
    unmountAll();
    vi.unstubAllGlobals();
  });

  const read = (items: PlanItemView[]) => {
    mock.plan = { ...mock.plan, read: { plan: plan(items), unplanned: [] } };
  };
  const screen = () =>
    mount(
      () =>
        ProjectScreen({ projectId: 'alpha', sessions: [] as WorkbenchSession[] }) as ReactElement,
    );
  const switchOf = (tree: unknown) =>
    nodes(tree as ReactElement).find((n) => n.props['aria-label'] === zh('project.plan.view'));
  const listOf = (tree: unknown) => find(tree as ReactElement, (n) => n.type === PlanList);

  // The graph's box gets an element and a width before its draw reads them.
  async function drawn(props: () => Parameters<typeof GraphDiagram>[0]) {
    const h = new HookHost(
      () => GraphDiagram(props()),
      (tree) => {
        for (const node of nodes(tree as ReactNode))
          if (node.props.ref && typeof node.props.ref === 'object') node.props.ref.current ??= {};
      },
    );
    hosts.push(h);
    h.render();
    const box = find(h.value, (n) => n.props.ref?.current).props.ref.current;
    Object.defineProperties(box, { clientWidth: { value: 960 }, clientHeight: { value: 440 } });
    const deadline = Date.now() + 10_000;
    while (!nodes(h.value).some((n) => n.type === xy.ReactFlow)) {
      if (Date.now() > deadline)
        throw new Error(
          `the graph did not draw; last render: ${JSON.stringify(
            nodes(h.value).map((n) => [
              typeof n.type === 'string' ? n.type : n.type?.name,
              n.props.className,
            ]),
          )}`,
        );
      await new Promise((resolve) => setTimeout(resolve, 0));
      await h.flush();
    }
    return h;
  }

  it('switches to the flow, where a node found by its name opens the same details as its row', async () => {
    read([landed, writing, item('viewer', { depends_on: ['schema'] })]);
    const h = screen();
    expect(listOf(h.value).props.view).toBe('list');
    expect(switchOf(h.value)).toBeDefined();
    switchOf(h.value)!.props.onValueChange('flow');
    h.render();
    expect(stored.get('pantheon.planView.alpha')).toBe('flow');
    const list = listOf(h.value);
    expect(list.props.view).toBe('flow');
    const shown = mount(() => PlanList(list.props) as ReactElement);
    const graph = find(shown.value, (n) => n.type === GraphDiagram);
    const g = await drawn(() => graph.props);
    const flow = find(g.value, (n) => n.type === xy.ReactFlow);
    expect(flow.props.nodesFocusable).toBe(true);
    const name = zhf('visual.graph.nodeStatus', {
      name: 'Title of schema',
      status: zh('visual.graph.status.running'),
    });
    const node = flow.props.nodes.find((n: { ariaLabel?: string }) => n.ariaLabel === name);
    expect(node.id).toBe('item:schema');
    flow.props.onNodeClick({}, node);
    h.render();
    expect(find(h.value, (n) => n.type === ItemInspector).props.item.id).toBe('schema');
    find(g.value, (n) => n.props['data-direction']).props.onKeyDown({
      key: 'Enter',
      target: { closest: () => ({ dataset: { id: 'item:viewer' } }) },
      preventDefault() {},
    });
    h.render();
    expect(find(h.value, (n) => n.type === ItemInspector).props.item.id).toBe('viewer');
  });
});
