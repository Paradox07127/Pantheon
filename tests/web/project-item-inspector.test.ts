import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChangeRow,
  PlanItemView,
  ProjectPlanView,
  WorkbenchSession,
} from '@pantheon/protocol';
import { mount, nodes, text, unmountAll } from './web-hook-host.js';

const mock = vi.hoisted(() => ({
  board: {} as any,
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
vi.mock('@/data/session-thread', () => ({
  useSessionThread: () => ({ data: null, loading: false, error: null, reload() {} }),
}));
import { runCommand } from '@/data/commands';
import { AgentList } from '@/screens/project/AgentList';
import { ItemInspector } from '@/screens/project/ItemInspector';
import { PlanList, PlanRow } from '@/screens/project/PlanList';
import { acceptAction, type ShownPlanItem } from '@/screens/project/project-model';
import { ProjectScreen } from '@/screens/project/ProjectScreen';
import { useShell } from '@/store';
import { zh, zhf } from './i18n-setup.js';

type Plan = NonNullable<ProjectPlanView['plan']>;

const change = (sessionId: string, extra: Partial<ChangeRow> = {}): ChangeRow => ({
  id: `session:${sessionId}`,
  kind: 'session',
  title: `change of ${sessionId}`,
  runtime: 'codex',
  branch: `pt/${sessionId}`,
  status: 'failed',
  gate: { state: 'failed', failed: ['Unit tests'] },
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
    ...(extra.change ? { session_id: extra.change.id.replace('session:', '') } : {}),
    ...extra,
  }) as ShownPlanItem;

const plan = (items: PlanItemView[]): Plan => ({
  session_id: 'lead',
  conductor_open: true,
  revision: 4,
  updated_at: '2026-11-26T09:00:00.000Z',
  milestones: [],
  items,
});

const listed = (id: string, extra: Partial<WorkbenchSession> = {}): WorkbenchSession =>
  ({
    id,
    title: `title of ${id}`,
    runtime: 'codex',
    state: 'idle',
    last_activity_at: '2026-11-26T09:00:00.000Z',
    ...extra,
  }) as WorkbenchSession;

const button = (tree: unknown, name: string) =>
  nodes(tree as ReactElement).find(
    (n) => n.type === 'button' && (text(n) === name || n.props['aria-label'] === name),
  );

beforeEach(() => {
  mock.board = {
    board: { cursor: 1, projects: [], sessions: [], workspaces: [], session_turns: [] },
    events: [],
    reads: {},
    status: { state: 'live' },
    resync: 0,
  };
  mock.plan = { read: null, error: null, loading: false, unavailable: false, stale: false };
  useShell.setState({ screen: 'project', sessionId: null });
  vi.mocked(runCommand).mockClear();
});
afterEach(() => unmountAll());

const inspector = (
  shown: ShownPlanItem,
  others: PlanItemView[] = [],
  sessions: WorkbenchSession[] = [],
) =>
  mount(
    () =>
      ItemInspector({
        item: shown,
        plan: plan([shown, ...others]),
        projectId: 'alpha',
        sessions,
        onClose() {},
      }) as ReactElement,
  );

describe('choosing a plan item', () => {
  const lead = listed('lead', { conductor: true });
  const items = [
    item('worked', { stage: 'checks', status: 'failed', change: change('worker') }),
    item('queued'),
  ];
  beforeEach(() =>
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => (key.startsWith('pantheon.planView.') ? 'list' : null),
      setItem() {},
    }),
  );
  afterEach(() => vi.unstubAllGlobals());

  /** The screen with its plan list, the list's rows and the inspector drawn in the same host. */
  const at = { projectId: 'alpha' };
  const screen = () =>
    mount(() => {
      const tree = ProjectScreen({ projectId: at.projectId, sessions: [lead] }) as ReactElement;
      const list = nodes(tree).find((n) => n.type === PlanList);
      const rows = nodes(list && PlanList(list.props))
        .filter((n) => n.type === PlanRow)
        .map((n) => PlanRow(n.props) as ReactElement<any>);
      const shown = nodes(tree).find((n) => n.type === ItemInspector);
      return { tree, rows, inspector: shown && (ItemInspector(shown.props) as ReactElement<any>) };
    });

  it('opens the details of the row it selects, an item without a session too, in place of the agents, and closes them', () => {
    mock.plan.read = { plan: plan(items), unplanned: [] };
    const h = screen();
    expect(h.value.inspector).toBeUndefined();
    expect(nodes(h.value.tree).some((n) => n.type === AgentList)).toBe(true);
    const title = nodes(h.value.rows[1]).find((n) => n.type === 'button')!;
    expect(text(title)).toBe('Title of queued');
    title.props.onClick();
    h.render();
    expect(h.value.inspector!.type).toBe('aside');
    expect(h.value.inspector!.props['aria-label']).toBe(
      zhf('project.inspector.label', { title: 'Title of queued' }),
    );
    expect(h.value.rows.map((row) => row.props['aria-current'])).toEqual([undefined, 'true']);
    expect(nodes(h.value.tree).some((n) => n.type === AgentList)).toBe(false);
    expect(useShell.getState()).toMatchObject({ screen: 'project', sessionId: null });

    h.value.rows[0]!.props.onClick();
    h.render();
    expect(h.value.inspector!.props['aria-label']).toBe(
      zhf('project.inspector.label', { title: 'Title of worked' }),
    );
    expect(useShell.getState()).toMatchObject({ screen: 'project', sessionId: null });

    button(h.value.inspector, zh('project.inspector.close'))!.props.onClick();
    h.render();
    expect(h.value.inspector).toBeUndefined();
    expect(h.value.rows.map((row) => row.props['aria-current'])).toEqual([undefined, undefined]);
    expect(nodes(h.value.tree).some((n) => n.type === AgentList)).toBe(true);
  });
});

describe('the item inspector', () => {
  it('opens the session the item describes and has no such button without one', () => {
    const h = inspector(
      item('self', { stage: 'write', session_ids: ['worker', 'lead'], session_id: 'lead' }),
    );
    button(h.value, zh('project.inspector.openSession'))!.props.onClick();
    expect(useShell.getState()).toMatchObject({ screen: 'sessions', sessionId: 'lead' });
    expect(
      button(inspector(item('queued')).value, zh('project.inspector.openSession')),
    ).toBeUndefined();
  });

  it('shows the runtime, the branch, the diff size and the evidence in one line', () => {
    const h = inspector(
      item('worked', {
        stage: 'checks',
        status: 'failed',
        change: change('worker'),
        diff: { files: 2, additions: 38, deletions: 6 },
        evidence: { level: 'report' },
      }),
    );
    const shown = text(h.value);
    expect(shown).toContain('pt/worker');
    expect(shown).toContain('+38 −6');
    const drawn = (name: string) =>
      nodes(h.value).filter((n) => typeof n.type === 'function' && n.type.name === name);
    expect(drawn('RowMark').map((n) => n.props.row.runtime)).toEqual(['codex']);
    expect(drawn('EvidenceMark').map((n) => n.props.evidence)).toEqual([{ level: 'report' }]);
  });
});

describe('accepting an item', () => {
  it.each([
    ['offers to accept an item not accepted', item('x'), true, '接受', null],
    [
      'offers to take back an accepted item',
      item('x', { accepted: { at: '2026-11-26T09:00:00.000Z' } }),
      false,
      '取消接受',
      null,
    ],
    [
      'keeps the accept off while a failure stands',
      item('x', { failure: { reason: 'Lint failed', at: 't', handled_by: 'you' } }),
      true,
      '接受',
      '失败没解决，还不能接受',
    ],
  ] as const)('%s', (_name, shown, accepted, label, blocked) => {
    expect(acceptAction(shown)).toEqual({ accepted, label, blocked });
  });

  it('shows the error when the daemon refuses it', async () => {
    vi.mocked(runCommand).mockResolvedValueOnce({
      ok: false,
      error: { code: 'revision_conflict', message: 'The plan changed' },
    } as never);
    const h = inspector(item('x'));
    button(h.value, '接受')!.props.onClick();
    await h.flush();
    const alert = nodes(h.value).find((n) => n.props.role === 'alert');
    expect(text(alert)).toContain('The plan changed');
  });
});
