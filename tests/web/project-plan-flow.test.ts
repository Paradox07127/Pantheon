import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanItemView, ProjectPlanView, WorkbenchSession } from '@pantheon/protocol';
import { HookHost, find, mount, named, nodes, text, unmountAll } from './web-hook-host.js';

const mock = vi.hoisted(() => ({
  plan: { read: null, error: null, loading: false, unavailable: false, stale: false } as any,
}));
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);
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
vi.mock('@/data/commands', () => ({
  runCommand: vi.fn(async () => ({ ok: true, value: null })),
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
  BaseEdge: function BaseEdge() {
    return null;
  },
  getBezierPath: () => ['', 0, 0],
  BackgroundVariant: { Dots: 'dots' },
  Position: { Left: 'left', Right: 'right', Top: 'top', Bottom: 'bottom' },
}));
vi.mock('../../apps/web/node_modules/@xyflow/react/dist/esm/index.mjs', () => xy);
vi.mock('../../apps/web/node_modules/@xyflow/react/dist/esm/index.js', () => xy);
import { runCommand } from '@/data/commands';
import { listText } from '@/lib/list-text';
import { ItemInspector } from '@/screens/project/ItemInspector';
import { PlanCanvas, PlanLegend } from '@/screens/project/PlanCanvas';
import { canvasLayout, fitViewport, type CanvasLayout } from '@/screens/project/plan-canvas-layout';
import { PlanList } from '@/screens/project/PlanList';
import { GateResults } from '@/screens/sessions/GateResults';
import { ProjectScreen } from '@/screens/project/ProjectScreen';
import { zh } from './i18n-setup.js';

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
    { id: 'signatures', title: 'Signature checks', state: 'open' },
    { id: 'audit', title: 'Audit log', state: 'open' },
  ],
  items,
});

const landed = item('helper', { stage: 'landed', status: 'merged', milestone: 'signatures' });
const writing = item('schema', { stage: 'write', status: 'running', milestone: 'audit' });
const dropped = item('draft', { stage: 'dropped', dropped: true });

const into = (l: CanvasLayout, to: string) =>
  Object.fromEntries(l.edges.filter((e) => e.to === to).map((e) => [e.from, e.state]));

describe('the plan as a graph', () => {
  it.each([
    [
      'puts each item into the lane of its milestone and the rest into the last lane',
      [item('stray', { milestone: 'unknown' }), landed, item('loose'), writing],
      (l: CanvasLayout) => l.lanes.map((lane) => [lane.id, lane.items]),
      [
        ['signatures', ['helper']],
        ['audit', ['schema']],
        [null, ['stray', 'loose']],
      ],
    ],
    [
      'draws one edge per dependency',
      [landed, writing, item('x', { depends_on: ['helper', 'schema'] })],
      (l: CanvasLayout) => Object.keys(into(l, 'item:x')),
      ['item:helper', 'item:schema'],
    ],
    [
      'draws no edge to an abandoned, dropped or unknown item',
      [
        item('given-up', { stage: 'abandoned', status: 'abandoned' }),
        dropped,
        item('x', { depends_on: ['given-up', 'draft', 'nowhere'] }),
      ],
      (l: CanvasLayout) => into(l, 'item:x'),
      {},
    ],
    [
      'colours an edge by its upstream: landed met, running or ready active, failed blocked, else pending',
      [
        landed,
        writing,
        item('ready', { stage: 'merge', status: 'ready' }),
        item('failing', { stage: 'checks', status: 'failed' }),
        item('asking', { stage: 'review', status: 'needs_you' }),
        item('queued'),
        item('x', { depends_on: ['helper', 'schema', 'ready', 'failing', 'asking', 'queued'] }),
      ],
      (l: CanvasLayout) => into(l, 'item:x'),
      {
        'item:helper': 'met',
        'item:schema': 'active',
        'item:ready': 'active',
        'item:failing': 'blocked',
        'item:asking': 'pending',
        'item:queued': 'pending',
      },
    ],
    [
      'joins the lane items with no downstream item in the lane to the milestone after them',
      [
        item('a', { milestone: 'audit' }),
        item('b', { milestone: 'audit', depends_on: ['a'] }),
        item('c', { milestone: 'audit', stage: 'landed', status: 'merged' }),
        item('d', { depends_on: ['b'] }),
      ],
      (l: CanvasLayout) => {
        const x = (id: string) => l.nodes.find((n) => n.id === id)!.x;
        return {
          edges: into(l, 'milestone:audit'),
          after: ['item:a', 'item:b', 'item:c'].every((id) => x(id) < x('milestone:audit')),
        };
      },
      { edges: { 'item:b': 'pending', 'item:c': 'met' }, after: true },
    ],
    [
      'gives the last lane no milestone',
      [item('loose')],
      (l: CanvasLayout) => l.nodes.map((n) => n.id),
      ['item:loose'],
    ],
    [
      'lists in the legend only the card states and edge kinds the plan shows',
      [item('base', { stage: 'landed', status: 'merged' }), item('next', { depends_on: ['base'] })],
      (l: CanvasLayout, p: Plan) => {
        const legend = PlanLegend({ plan: p, layout: l });
        const names = (label: string) =>
          nodes(find(legend, (n) => n.props['aria-label'] === label).props.children)
            .filter((n) => n.type === 'li')
            .map(text);
        return {
          cards: names(zh('project.canvas.legend.cards')),
          edges: names(zh('project.canvas.legend.edges')),
        };
      },
      {
        cards: [zh('project.plan.stage.notStarted'), zh('project.plan.stage.landed')],
        edges: [zh('project.plan.stage.landed')],
      },
    ],
  ] as const)('%s', (_name, items, read, expected) => {
    const p = plan([...items]);
    expect(read(canvasLayout(p, 960), p)).toEqual(expected);
  });

  it.each([
    ['keeps a graph that fits at full size and centres it', [400, 200], [960, 440], [1, 280, 24]],
    ['shrinks a wide graph to the width', [1520, 200], [960, 440], [0.6, 24, 24]],
    ['shrinks a tall graph to the height', [600, 784], [960, 440], [0.5, 330, 24]],
    ['stops at half size and starts at the corner', [4000, 2000], [960, 440], [0.5, 24, 24]],
  ] as const)('fits the whole graph into the box: %s', (_name, graph, box, [zoom, x, y]) => {
    const fit = fitViewport(
      { width: graph[0], height: graph[1] },
      { width: box[0], height: box[1] },
      24,
    );
    expect([fit.zoom, fit.x, fit.y]).toEqual([zoom, x, y]);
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

  // The canvas box gets an element with a width before its first layout reads it.
  function drawn(props: Parameters<typeof PlanCanvas>[0]) {
    const h = new HookHost(
      () => PlanCanvas(props),
      (tree) => {
        for (const node of nodes(tree as ReactNode))
          if (node.props.ref && typeof node.props.ref === 'object')
            node.props.ref.current ??= { clientWidth: 960 };
      },
    );
    hosts.push(h);
    h.render();
    return h;
  }

  it.each([
    ['shows the flow when no view was stored', [landed, writing], undefined, 'flow', true],
    ['keeps a stored list choice', [landed, writing], 'list', 'list', true],
    [
      'offers the flow for a plan without dependencies',
      [item('alone'), item('other')],
      'flow',
      'flow',
      true,
    ],
    ['falls back to the list when every item is dropped', [dropped], 'flow', 'list', false],
  ] as const)('%s', (_name, items, choice, view, offered) => {
    if (choice) stored.set('pantheon.planView.alpha', choice);
    read([...items]);
    const h = screen();
    expect(listOf(h.value).props.view).toBe(view);
    expect(nodes(switchOf(h.value)).some((n) => n.props.value === 'flow')).toBe(offered);
  });

  it('switches between list and flow, where a card found by its title and status opens the same details as its row', () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    read([landed, writing, item('viewer', { depends_on: ['schema'] })]);
    const h = screen();
    expect(listOf(h.value).props.view).toBe('flow');
    switchOf(h.value)!.props.onValueChange('list');
    h.render();
    expect(stored.get('pantheon.planView.alpha')).toBe('list');
    expect(listOf(h.value).props.view).toBe('list');
    switchOf(h.value)!.props.onValueChange('flow');
    h.render();
    expect(stored.get('pantheon.planView.alpha')).toBe('flow');
    const list = listOf(h.value);
    expect(list.props.view).toBe('flow');
    const shown = mount(() => PlanList(list.props) as ReactElement);
    const canvas = find(shown.value, (n) => n.type === PlanCanvas);
    const g = drawn(canvas.props);
    const flow = find(g.value, (n) => n.type === xy.ReactFlow);
    expect(flow.props.nodesFocusable).toBe(true);
    const name = listText('Title of schema', zh('components.sessionState.running'));
    const node = flow.props.nodes.find((n: { ariaLabel?: string }) => n.ariaLabel === name);
    expect(node.focusable).not.toBe(false);
    flow.props.onNodeClick({}, node);
    h.render();
    expect(find(h.value, (n) => n.type === ItemInspector).props.item.id).toBe('schema');
    find(g.value, (n) => typeof n.props.onKeyDown === 'function').props.onKeyDown({
      key: 'Enter',
      target: { closest: () => ({ dataset: { id: node.id.replace('schema', 'viewer') } }) },
      preventDefault() {},
    });
    h.render();
    expect(find(h.value, (n) => n.type === ItemInspector).props.item.id).toBe('viewer');
    const milestone = flow.props.nodes.find(
      (n: { ariaLabel?: string }) => n.ariaLabel === '里程碑 Signature checks，进行中',
    );
    flow.props.onNodeClick({}, milestone);
    h.render();
    expect(find(h.value, (n) => n.type === ItemInspector).props.item.id).toBe('viewer');
  });
  type Gate = Plan['milestones'][number];
  const gated = (audit: Partial<Gate>, signatures: Partial<Gate> = { state: 'done' }) => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    const p = plan([landed, writing]);
    p.milestones = [
      { ...p.milestones[0]!, ...signatures },
      { ...p.milestones[1]!, ...audit } as Gate,
    ];
    const g = drawn({ plan: p, sessions: [], selected: null, onSelect() {}, projectId: 'alpha' });
    const flow = find(g.value, (n) => n.type === xy.ReactFlow);
    const node = flow.props.nodes.find((n: { id: string }) => n.id === 'milestone:audit');
    const card = mount(() => flow.props.nodeTypes.milestone({ data: node.data }) as ReactElement);
    return { g, node, card };
  };
  const toggle = (tree: unknown) =>
    nodes(tree as ReactElement).find((n) => n.type === 'input' && n.props.type === 'checkbox');

  const checkRun: Gate['check_run'] = {
    id: 'check-1',
    commit: 'abc1234',
    started_at: '2026-11-26T09:00:00.000Z',
    finished_at: '2026-11-26T09:01:12.000Z',
    results: [
      {
        name: 'typecheck',
        argv: ['pnpm', 'typecheck'],
        exit_code: 0,
        duration_ms: 30_000,
        timed_out: false,
        output: 'ok',
        state: 'passed',
      },
      {
        name: 'e2e-smoke',
        argv: ['pnpm', 'e2e'],
        exit_code: 1,
        duration_ms: 42_000,
        timed_out: false,
        output: 'FAIL smoke',
        state: 'failed',
      },
    ],
    failed: 'e2e-smoke',
  };
  const failedChecks: Partial<Gate> = {
    state: 'check_failed',
    check: { passed: 1, total: 3, failed: 'e2e-smoke' },
    check_run: checkRun,
  };
  const checking: Partial<Gate> = {
    state: 'checking',
    check: { passed: 2, total: 3 },
    check_run: { id: 'check-1', started_at: '2026-11-26T09:00:00.000Z', results: [] },
  };

  it.each([
    [{ state: 'locked' }, { state: 'open' }, '里程碑 Audit log，锁定，等 Signature checks 完成'],
    [{ state: 'open' }, undefined, '里程碑 Audit log，进行中'],
    [{ state: 'checking' }, undefined, '里程碑 Audit log，检查中'],
    [{ state: 'check_failed' }, undefined, '里程碑 Audit log，检查失败'],
    [checking, undefined, '里程碑 Audit log，检查中，验收命令 2 / 3'],
    [failedChecks, undefined, '里程碑 Audit log，检查失败，e2e-smoke 失败'],
    [{ state: 'waiting_you', require_user_accept: true }, undefined, '里程碑 Audit log，等你验收'],
    [
      { state: 'done', require_user_accept: true, done_at: '2026-11-26T09:00:00.000Z' },
      undefined,
      '里程碑 Audit log，完成，你验收',
    ],
  ] as const)('names a milestone by its state: %o', (audit, signatures, name) => {
    const { node } = gated(audit, signatures);
    expect(node.ariaRole).toBe('group');
    expect(node.ariaLabel).toBe(name);
  });

  it('names a locked lane as locked', () => {
    const { g } = gated({ state: 'locked' }, { state: 'open' });
    const lanes = named(g.value, 'Lanes');
    const groups = nodes((lanes.type as (props: unknown) => ReactNode)(lanes.props))
      .filter((n) => n.props.role === 'group')
      .map((n) => n.props['aria-label']);
    expect(groups).toEqual([
      'Signature checks，进行中',
      'Audit log，锁定，等 Signature checks 完成',
    ]);
  });

  it('asks for the user acceptance at the plan revision, and offers no switch once done', async () => {
    vi.mocked(runCommand).mockClear();
    const { card } = gated({ state: 'open' });
    toggle(card.value)!.props.onChange({ target: { checked: true } });
    await card.flush();
    expect(runCommand).toHaveBeenCalledWith(
      'project.plan.milestone.require',
      { project_id: 'alpha', milestone_id: 'audit', required: true },
      4,
    );
    vi.mocked(runCommand).mockResolvedValueOnce({
      ok: false,
      error: { code: 'stale_revision', message: 'The plan changed' },
    } as never);
    toggle(card.value)!.props.onChange({ target: { checked: false } });
    await card.flush();
    expect(find(card.value, (n) => n.props.role === 'alert')).toBeTruthy();
    const done = gated({ state: 'done', done_at: '2026-11-26T09:00:00.000Z' });
    expect(toggle(done.card.value)).toBeUndefined();
    expect(text(done.card.value)).toContain('自动验收');
  });

  it('shows the failed check, reruns the checks at the plan revision and opens the run log', async () => {
    vi.mocked(runCommand).mockClear();
    const { card } = gated(failedChecks);
    expect(text(card.value)).toContain('e2e-smoke');
    const press = (label: string) =>
      find(card.value, (n) => n.type === 'button' && text(n) === label);
    press(zh('project.canvas.milestone.recheck')).props.onClick();
    await card.flush();
    expect(runCommand).toHaveBeenCalledWith(
      'project.plan.milestone.recheck',
      { project_id: 'alpha', milestone_id: 'audit' },
      4,
    );
    vi.mocked(runCommand).mockResolvedValueOnce({
      ok: false,
      error: { code: 'stale_revision', message: 'The plan changed' },
    } as never);
    press(zh('project.canvas.milestone.recheck')).props.onClick();
    await card.flush();
    expect(find(card.value, (n) => n.props.role === 'alert')).toBeTruthy();
    expect(nodes(card.value).some((n) => n.type === GateResults)).toBe(false);
    press(zh('project.canvas.milestone.log')).props.onClick();
    card.render();
    const results = find(card.value, (n) => n.type === GateResults);
    expect(text(mount(() => GateResults(results.props)).value)).toContain('e2e-smoke');
  });

  it('shows a milestone waiting for acceptance without an accept button on the canvas', () => {
    const { card } = gated({ state: 'waiting_you', require_user_accept: true });
    expect(text(card.value)).toContain('等你验收');
    expect(nodes(card.value).filter((n) => n.type === 'button')).toEqual([]);
  });
});
