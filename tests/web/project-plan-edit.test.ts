import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@pantheon/domain';
import type { PlanItemView, ProjectPlanView, WorkbenchSession } from '@pantheon/protocol';
import { find, mount, nodes, text, unmountAll } from './web-hook-host.js';

const mock = vi.hoisted(() => ({
  board: {} as any,
  listeners: new Set<(state: any) => void>(),
  plan: { read: null, error: null, loading: false, unavailable: false, stale: false } as any,
}));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
vi.mock('@/data/board', async (actual) => ({
  ...(await actual<object>()),
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
    subscribe: (listener: (state: any) => void) => {
      mock.listeners.add(listener);
      return () => mock.listeners.delete(listener);
    },
  }),
}));
vi.mock('@/data/commands', async (actual) => ({
  ...(await actual<object>()),
  runCommand: vi.fn(async () => ({ ok: true, value: null })),
}));
vi.mock('@/data/project-plan', () => ({
  useProjectPlan: () => ({ ...mock.plan, reload() {} }),
}));
vi.mock('@/data/project-resident', () => ({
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
import { runCommand } from '@/data/commands';
import { EMPTY_DRAFT, watchPlanTurns } from '@/screens/project/plan-edit';
import { PlanEditor, setPlanDraft } from '@/screens/project/PlanEditor';
import { PlanList, PlanRow } from '@/screens/project/PlanList';
import { useShell } from '@/store';
import { zh, zhf } from './i18n-setup.js';

type Plan = NonNullable<ProjectPlanView['plan']>;

const item = (id: string, title: string, extra: Partial<PlanItemView> = {}): PlanItemView => ({
  id,
  title,
  milestone: 'm-1',
  stage: 'plan',
  status: 'not_started',
  gate_runs: [],
  ...extra,
});

const plan = (extra: Partial<Plan> = {}): Plan => ({
  session_id: 'lead',
  conductor_open: true,
  revision: 4,
  updated_at: '2026-11-26T09:00:00.000Z',
  milestones: [{ id: 'm-1', title: 'Beta', state: 'open' }],
  items: [
    item('plan-1', 'API'),
    item('plan-2', 'Docs'),
    item('plan-3', 'Fix login'),
    item('plan-5', 'Old idea', { stage: 'dropped', dropped: true }),
    item('plan-7', 'Ship', { accepted: { at: '2026-11-25T09:00:00.000Z' } }),
  ],
  ...extra,
});

const lead: WorkbenchSession = {
  id: 'lead',
  created_at: '2026-11-20T09:00:00.000Z',
  title: 'Lead',
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: 'workspace-lead',
  workspace_kind: 'linked_worktree',
  state: 'idle',
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-11-20T10:00:00.000Z',
  changes: null,
  merge: null,
  conductor: true,
};

const onBoard = (state: Session['state'], turn_count: number): Session =>
  ({
    id: 'lead',
    revision: 9,
    project_id: 'alpha',
    runtime: 'claude',
    state,
    turn_count,
  }) as Session;

/** Puts the main agent on the board as the daemon's next update. */
const setSession = (session: Session) => {
  mock.board = { ...mock.board, board: { ...mock.board.board, sessions: [session] } };
  mock.listeners.forEach((listener) => listener(mock.board));
};

/** The plan once the main agent wrote the rename sent to it. */
const written = () =>
  plan({
    revision: 5,
    items: plan().items.map((i) =>
      i.id === 'plan-3' ? { ...i, title: 'Fix login and logout' } : i,
    ),
  });

let shown: Plan;
const listProps = (extra: Partial<Parameters<typeof PlanList>[0]> = {}) => ({
  plan: shown,
  sessions: [lead],
  selected: null,
  onSelect() {},
  projectId: 'alpha',
  main: lead,
  ...extra,
});

/** The plan list as drawn; in edit it is the editor's own tree. */
const list = (extra: Partial<Parameters<typeof PlanList>[0]> = {}) =>
  mount(() => {
    const tree = PlanList(listProps(extra)) as ReactElement<any> | null;
    return tree?.type === PlanEditor ? (PlanEditor(tree.props) as ReactElement) : tree;
  });

const buttonNamed = (tree: unknown, name: string) =>
  nodes(tree as ReactElement).find(
    (n) => n.type === 'button' && (n.props['aria-label'] ?? text(n)) === name,
  );
const inputs = (tree: unknown) => nodes(tree as ReactElement).filter((n) => n.type === 'input');
const titleInput = (tree: unknown, title: string) =>
  inputs(tree).find((n) => n.props['aria-label'] === zhf('project.plan.edit.itemTitle', { title }));
const rowOf = (tree: unknown, title: string) =>
  nodes(tree as ReactElement)
    .filter((n) => n.type === 'li')
    .find((li) => nodes(li).includes(titleInput(tree, title)!))!;
const editedMarks = (tree: unknown) =>
  nodes(tree as ReactElement).filter(
    (n) => n.props.role === 'img' && n.props['aria-label'] === zh('project.plan.edit.edited'),
  );
const sendButton = (tree: unknown) => buttonNamed(tree, zh('project.plan.edit.send'))!;
const sentLines = () => {
  const input = vi.mocked(runCommand).mock.calls.at(-1)![1].input as string;
  const [head, ...lines] = input.split('\n');
  expect(head).toContain('write_plan');
  return lines;
};
const send = async () => {
  const h = list();
  sendButton(h.value).props.onClick();
  await h.flush();
  return h;
};
/** The ids of the read-only rows marked pending. */
const pendingRows = () =>
  nodes(list().value)
    .filter((n) => n.type === PlanRow)
    .filter((n) => n.props.pending)
    .map((n) => n.props.item.id)
    .sort();
const pendingMarks = (tree: unknown) =>
  nodes(tree as ReactElement).filter(
    (n) => n.props.role === 'img' && n.props['aria-label'] === zh('project.plan.pending'),
  );

beforeEach(() => {
  shown = plan();
  mock.board = {
    board: { cursor: 1, projects: [], sessions: [onBoard('open', 1)], workspaces: [] },
    events: [],
    reads: {},
    status: { state: 'live' },
    resync: 0,
  };
  useShell.setState({ screen: 'project', planDrafts: {}, planPending: {}, planErrors: {} });
  vi.mocked(runCommand).mockClear();
  watchPlanTurns();
});
afterEach(() => {
  unmountAll();
  mock.listeners.clear();
});

const startEdit = () => buttonNamed(list().value, zh('project.plan.edit'))!.props.onClick();

describe('editing the plan', () => {
  it.each([
    [
      'a new title',
      (tree: unknown) =>
        titleInput(tree, 'Fix login')!.props.onChange({
          target: { value: 'Fix login and logout' },
        }),
      ['rename plan-3 "Fix login" -> "Fix login and logout"'],
      'Fix login',
      ['plan-3'],
    ],
    [
      'a dropped item',
      (tree: unknown) =>
        buttonNamed(rowOf(tree, 'API'), zh('project.plan.edit.drop'))!.props.onClick(),
      ['drop plan-1 "API"'],
      'API',
      ['plan-1'],
    ],
    [
      'an item restored',
      (tree: unknown) =>
        buttonNamed(rowOf(tree, 'Old idea'), zh('project.plan.edit.restore'))!.props.onClick(),
      ['restore plan-5 "Old idea"'],
      'Old idea',
      ['plan-5'],
    ],
    [
      'an item moved up',
      (tree: unknown) =>
        buttonNamed(rowOf(tree, 'Docs'), zh('project.plan.edit.up'))!.props.onClick(),
      [
        'order milestone m-1 "Beta": plan-2 "Docs", plan-1 "API", plan-3 "Fix login", plan-5 "Old idea", plan-7 "Ship"',
      ],
      'Docs',
      ['plan-1', 'plan-2'],
    ],
    [
      'an item moved down',
      (tree: unknown) =>
        buttonNamed(rowOf(tree, 'API'), zh('project.plan.edit.down'))!.props.onClick(),
      [
        'order milestone m-1 "Beta": plan-2 "Docs", plan-1 "API", plan-3 "Fix login", plan-5 "Old idea", plan-7 "Ship"',
      ],
      'API',
      ['plan-1', 'plan-2'],
    ],
    [
      'a milestone turned round',
      () =>
        setPlanDraft('alpha', {
          ...EMPTY_DRAFT,
          order: { 'm-1': ['plan-3', 'plan-5', 'plan-7', 'plan-1', 'plan-2'] },
        }),
      [
        'order milestone m-1 "Beta": plan-3 "Fix login", plan-5 "Old idea", plan-7 "Ship", plan-1 "API", plan-2 "Docs"',
      ],
      'API',
      ['plan-1', 'plan-2', 'plan-3', 'plan-5', 'plan-7'],
    ],
  ])(
    'sends %s as its line and marks its row',
    async (_name, edit, lines, title, pending: string[]) => {
      startEdit();
      edit(list().value);
      const h = list();
      expect(editedMarks(rowOf(h.value, title))).toHaveLength(1);
      await send();
      expect(sentLines()).toEqual(lines);
      expect(pendingRows()).toEqual(pending);
    },
  );

  it('sends a new item at the end of its milestone after the last item', async () => {
    startEdit();
    buttonNamed(list().value, zhf('project.plan.edit.addTo', { group: 'Beta' }))!.props.onClick();
    const added = inputs(list().value).find(
      (n) => n.props['aria-label'] === zhf('project.plan.edit.newTitle', { group: 'Beta' }),
    )!;
    added.props.onChange({ target: { value: 'Write release notes' } });
    expect(editedMarks(list().value)).toHaveLength(1);
    await send();
    expect(sentLines()).toEqual([
      'add "Write release notes" to milestone m-1 "Beta", after plan-7 "Ship"',
    ]);
    const beta = () =>
      find(list().value, (n) => n.props.role === 'group' && n.props['aria-label'] === 'Beta');
    const row = nodes(beta())
      .filter((n) => n.type === 'li')
      .find((li) => text(li).includes('Write release notes'));
    expect(row).toBeDefined();
    expect(pendingMarks(row)).toHaveLength(1);
    expect(nodes(row).filter((n) => n.type === 'button')).toEqual([]);
    shown = written();
    expect(text(beta())).not.toContain('Write release notes');
  });

  /** New items sent to the main agent in the turn it is about to run, not yet written. */
});

describe('sending the edits', () => {
  const renameAndDrop = () => {
    startEdit();
    const h = list();
    titleInput(h.value, 'Fix login')!.props.onChange({ target: { value: 'Fix login and logout' } });
    buttonNamed(rowOf(list().value, 'API'), zh('project.plan.edit.drop'))!.props.onClick();
  };

  it.each([
    ['sends to an idle main agent', 'open', 'session.send'],
    ['steers a running main agent', 'running', 'session.steer'],
  ] as const)('%s', async (_name, state, command) => {
    setSession(onBoard(state, 1));
    renameAndDrop();
    await send();
    expect(runCommand).toHaveBeenCalledWith(
      command,
      { session_id: 'lead', input: expect.any(String) },
      9,
    );
    expect(sentLines()).toEqual([
      'drop plan-1 "API"',
      'rename plan-3 "Fix login" -> "Fix login and logout"',
    ]);
    expect(inputs(list().value)).toEqual([]);
  });
});

describe('edits sent and not yet written', () => {
  const rename = () => {
    startEdit();
    titleInput(list().value, 'Fix login')!.props.onChange({
      target: { value: 'Fix login and logout' },
    });
  };
  const sendTwo = async () => {
    rename();
    buttonNamed(rowOf(list().value, 'API'), zh('project.plan.edit.drop'))!.props.onClick();
    await send();
  };

  it('marks the items the edits name as pending', async () => {
    await sendTwo();
    expect(pendingRows()).toEqual(['plan-1', 'plan-3']);
    const row = nodes(list().value).find(
      (n) => n.type === PlanRow && n.props.item.id === 'plan-3',
    )!;
    const marks = nodes(PlanRow(row.props) as ReactElement).filter(
      (n) => n.props.role === 'img' && n.props['aria-label'] === zh('project.plan.pending'),
    );
    expect(marks).toHaveLength(1);
  });
});
