import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectTrace, SessionTrace, WorkbenchSession } from '@pantheon/protocol';
import { find, mount, named, nodes, text, unmountAll } from './web-hook-host.js';
import { zh } from './i18n-setup.js';

const mock = vi.hoisted(() => ({
  sessions: null as WorkbenchSession[] | null,
  snapshot: [] as { id: string; spawned_by?: { session_id: string } }[],
  spans: new Map() as ReadonlyMap<string, unknown[]>,
  spanReads: [] as string[][],
  trace: null as unknown,
  traceReads: [] as { projectId: string | null; window: unknown }[],
  stats: null as unknown,
  statsReads: [] as unknown[],
  commands: [] as { type: string; input: unknown }[],
  // The approval answers wait on this while it is set.
  answered: null as Promise<void> | null,
  needs: [] as unknown[],
  needsError: null as string | null,
  needsReloads: 0,
  // The command result is a success while this is set.
  accepted: false,
  setState: vi.fn(),
}));
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);
vi.mock('@/data/board', () => ({
  useBoard: (selector: any) =>
    selector({
      board: { sessions: mock.snapshot },
      events: [],
      trace_revision: 0,
      resync: 0,
      status: { state: 'live' },
    }),
}));
vi.mock('@/data/trace', () => ({
  useRunSpans: (_projectId: string | null, ids: readonly string[]) => {
    mock.spanReads.push([...ids]);
    return Object.assign(new Map([...mock.spans].filter(([id]) => ids.includes(id))), {
      failed: new Set(),
      loading: false,
      stale: false,
      readAt: new Map(),
      errors: new Map(),
      reload() {},
    });
  },
  useProjectTrace: (projectId: string | null, window: unknown) => {
    mock.traceReads.push({ projectId, window });
    return {
      data: projectId ? mock.trace : null,
      loading: false,
      stale: false,
      error: null,
      reload() {},
    };
  },
  useTraceTick: () => 0,
}));
vi.mock('@/data/workbench-sessions', async (actual) => {
  const real = await actual<typeof import('@/data/workbench-sessions')>();
  return {
    ...real,
    useQuery: (...args: Parameters<typeof real.useQuery>) => {
      const [method, key, params] = args;
      if (method !== 'project.trace.stats') return real.useQuery(...args);
      mock.statsReads.push(key && params(key));
      return { data: key ? mock.stats : null, loading: false, error: null, reload() {} };
    },
  };
});
vi.mock('@/data/commands', () => ({
  runCommand: async (type: string, input: unknown) => {
    mock.commands.push({ type, input });
    await mock.answered;
    if (mock.accepted) return { ok: true, value: null };
    return {
      ok: false,
      error: { code: 'not_waiting', message: 'The approval is no longer waiting' },
    };
  },
}));
vi.mock('@/data/needs-you', async (actual) => ({
  ...(await actual<object>()),
  useNeedsYou: () => ({
    items: mock.needs,
    loading: false,
    error: mock.needsError,
    reload: () => mock.needsReloads++,
  }),
}));
vi.mock('@/data/logs', async (actual) => ({
  ...(await actual<object>()),
  useEventHistory: () => ({ events: null, error: null, reload: () => undefined }),
}));
vi.mock('@/store', () => {
  const state = { openSession: () => undefined };
  return {
    useShell: Object.assign((selector: any) => selector(state), {
      getState: () => state,
      setState: (patch: unknown) => mock.setState(patch),
    }),
  };
});
import { callRows, type CallRow } from '@/screens/runtime/call-rows';
import { HISTORY_BUCKET_MS } from '@/data/run-history';
import { runForest, type RunCall } from '@/screens/runtime/run-tree';
import { liveFigures } from '@/screens/runtime/run-stats';
import { RunsView } from '@/screens/runtime/RuntimeScreen';
import { CallDetail } from '@/screens/runtime/CallDetail';
import { CallTable } from '@/screens/runtime/CallTable';

type Span = SessionTrace['spans'][number];
type Lane = ProjectTrace['lanes'][number];

const NOW = Date.UTC(2026, 10, 13, 12);

const span = (id: string, extra: Partial<Span> = {}): Span => ({
  id,
  parent: null,
  turn: 'turn',
  kind: 'tool',
  name: 'Read',
  start: null,
  end: null,
  status: 'ok',
  timing: 'daemon',
  ...extra,
});

const turn = (id: string, extra: Partial<Span> = {}) =>
  span(id, { kind: 'turn', name: id, turn: id, ...extra });

const call = (id: string, turnId: string, extra: Partial<Span> = {}) =>
  span(id, { parent: turnId, turn: turnId, ...extra });

const listed = (id: string, extra: Partial<WorkbenchSession> = {}): WorkbenchSession => ({
  id,
  created_at: new Date(NOW - 120_000).toISOString(),
  title: `title of ${id}`,
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: `workspace-${id}`,
  workspace_kind: 'linked_worktree',
  state: 'running',
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: new Date(NOW).toISOString(),
  changes: null,
  merge: null,
  ...extra,
});

const SESSIONS = [
  listed('lead-1', { title: 'lead' }),
  listed('worker-1'),
  listed('worker-done', {
    state: 'merged',
    last_activity_at: new Date(NOW - 60_000).toISOString(),
  }),
];
const SNAPSHOT = [
  { id: 'lead-1' },
  { id: 'worker-1', spawned_by: { session_id: 'lead-1' } },
  { id: 'worker-done', spawned_by: { session_id: 'lead-1' } },
];
const PARENTS = new Map([
  ['worker-1', 'lead-1'],
  ['worker-done', 'lead-1'],
]);

const SPANS = new Map<string, Span[]>([
  [
    'lead-1',
    [
      turn('lead-turn', { start: NOW - 100_000, status: 'running' }),
      call('lead-think', 'lead-turn', {
        kind: 'llm',
        name: 'claude-opus',
        start: NOW - 90_000,
        end: NOW - 89_000,
        tokens: { input: 100, output: 20 },
      }),
    ],
  ],
  [
    'worker-1',
    [
      turn('w-turn', { start: NOW - 60_000, status: 'running' }),
      call('w-read', 'w-turn', { start: NOW - 50_000, end: NOW - 49_000 }),
      call('w-bash', 'w-turn', {
        name: 'Bash',
        start: NOW - 30_000,
        end: NOW - 9_000,
        status: 'error',
      }),
      call('w-edit', 'w-turn', { name: 'Edit', start: NOW - 5_000, status: 'running' }),
    ],
  ],
  [
    'worker-done',
    [
      turn('d-turn', {
        start: NOW - 120_000,
        end: NOW - 60_000,
        tokens: { input: 30, output: 0 },
      }),
      call('d-read', 'd-turn', { start: NOW - 110_000, end: NOW - 109_800 }),
    ],
  ],
]);

const lane = (key: string, turns: Lane['turns'], tokens = 0): Lane => ({
  lane: {
    key,
    source: key.startsWith('native:') ? 'external' : 'pantheon',
    runtime: 'claude',
    ...(!key.startsWith('native:') && { session_id: key }),
    native_id: key,
    title: `title of ${key}`,
    cwd: '/repo',
  },
  stats: {
    sessions: 1,
    turns: turns.length,
    llm: 0,
    tool: 0,
    error: 0,
    tokens: { input: tokens, output: 0 },
    active_ms: 0,
    commits: 0,
  },
  turns,
});

const TRACE: ProjectTrace = {
  epoch: null,
  from: new Date(NOW - 3_600_000).toISOString(),
  to: new Date(NOW).toISOString(),
  indexing: null,
  stats: {
    sessions: 2,
    turns: 3,
    llm: 3,
    tool: 9,
    error: 1,
    tokens: { input: 1000, output: 200 },
    active_ms: 0,
    commits: 0,
  },
  lanes: [
    lane(
      'native:claude:older',
      [
        {
          id: 'o-turn',
          start: NOW - 50 * 60_000,
          end: NOW - 40 * 60_000,
          status: 'ok',
          segments: [],
        },
      ],
      300,
    ),
    lane(
      'worker-done',
      [{ id: 'd-turn', start: NOW - 120_000, end: NOW - 60_000, status: 'ok', segments: [] }],
      30,
    ),
    lane(
      'worker-1',
      [{ id: 'w-turn', start: NOW - 60_000, end: null, status: 'running', segments: [] }],
      500,
    ),
  ],
  buckets: [
    { at: NOW - 1_200_000, llm: 1, tool: 2, error: 0 },
    { at: NOW - 600_000, llm: 2, tool: 7, error: 1 },
  ],
};

const forestOf = () => runForest(SESSIONS, PARENTS, SPANS);

describe('run figures', () => {
  it('counts the calls, failures, finished durations, tokens and the calls of each recent minute', () => {
    expect(liveFigures(forestOf(), SPANS, NOW)).toEqual({
      calls: 5,
      failed: 1,
      median: 1000,
      p95: 21_000,
      tokens: 150,
      unreported: 0,
      cacheHit: null,
      spark: [0, 0, 0, 0, 0, 0, 0, 0, 2, 3],
    });
  });
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  mock.sessions = SESSIONS;
  mock.snapshot = SNAPSHOT;
  mock.spans = SPANS;
  mock.spanReads = [];
  mock.trace = TRACE;
  mock.traceReads = [];
  mock.stats = { failed_tool_calls: 2 };
  mock.statsReads = [];
  mock.commands = [];
  mock.answered = null;
  mock.needs = [];
  mock.needsError = null;
  mock.needsReloads = 0;
  mock.accepted = false;
  mock.setState = vi.fn();
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const table = (tree: unknown) => named(tree as any, 'CallTable');
const rowsOf = (tree: unknown): CallRow[] => {
  const { props } = table(tree);
  return callRows({ ...props, toggled: new Set(), filter: undefined }).rows;
};
const figures = (tree: unknown) =>
  find(tree as any, (n) => n.props['aria-label'] === zh('runs.page.figures'));
describe('runs now', () => {
  const now = () =>
    mount(() => RunsView({ projectId: 'project-a', sessions: mock.sessions, view: 'now' }));

  it('shows the running sessions in the call table with the page filter and the row keys', () => {
    const h = now();
    const { props } = table(h.value);
    expect(props.view).toBe('now');
    expect(props.forest.trees.map((n: any) => n.id)).toEqual(['lead-1']);
    expect(props.forest.trees[0].children.map((n: any) => n.id)).toEqual(['worker-1']);
    expect(props.filter).toEqual({ only: 'all', text: '', slowMs: 5_000 });
    expect(props.keys).toEqual({ next: 'trace-next', previous: 'trace-previous' });
    expect(mock.traceReads.every((read) => read.projectId === null)).toBe(true);
  });

  it('hands the table the questions waiting on an answer and sends the answers given', async () => {
    const questions = [
      { question: 'Which db?', header: 'Database', options: [], multiSelect: false },
    ];
    mock.sessions = [
      listed('asker', {
        state: 'waiting',
        waiting: 1,
        waiting_kind: 'question',
        waiting_request: { id: 'question-1', revision: 3, tool: 'AskUserQuestion' },
      }),
    ];
    mock.snapshot = [];
    mock.needs = [
      {
        source: { table: 'approvals', id: 'question-1', revision: 3 },
        kind: 'permission',
        reason: 'permission_requested',
        project_id: 'project-a',
        session_id: 'asker',
        status: 'pending',
        created_at: NOW,
        questions,
        actions: [{ command: 'approval.respond', allowed: true }],
      },
    ];
    const h = now();
    expect([...table(h.value).props.asked]).toEqual([['question-1', { questions, reason: null }]]);
    table(h.value).props.onAnswer('question-1', { 'Which db?': 'sqlite' });
    await h.flush();
    expect(mock.commands).toEqual([
      {
        type: 'approval.respond',
        input: {
          approval_id: 'question-1',
          decision: 'approve',
          answers: { 'Which db?': 'sqlite' },
        },
      },
    ]);
    expect(find(h.value, (n) => n.props.role === 'alert').props.children).toBeTruthy();
    expect([...table(h.value).props.responding]).toEqual([]);
  });

  it('lays the call detail over a narrow table and returns focus to the row when it closes', () => {
    const h = now();
    const page = () => find(h.value, (n) => n.props.className === 'rpg');
    page().props.ref({ clientWidth: 720, clientHeight: 600 });
    h.render();
    const detail = () =>
      nodes(h.value).find((n) => typeof n.type === 'function' && n.type.name === 'CallDetail');
    expect(detail()).toBeUndefined();

    const focus = vi.fn();
    const pick = (key: string) => {
      table(h.value).props.onSelect(rowsOf(h.value).find((r) => r.key === key)!);
      h.render();
      table(h.value).props.tableRef.current = { focus };
      const shown = detail()!;
      expect(shown.props.over).toBe(true);
      expect(page().props['data-detail']).toBeUndefined();
      const drawer = mount(() => CallDetail(shown.props));
      const aside = find(drawer.value, (n) => n.type === 'aside');
      expect(aside.props['aria-label']).toBe(zh('runs.detail.label'));
      return aside;
    };
    const closed = (key: string) => {
      h.render();
      expect(detail()).toBeUndefined();
      expect(table(h.value).props.selected).toBe(key);
      expect(focus).toHaveBeenCalledTimes(1);
      focus.mockClear();
    };

    const escape = { key: 'Escape', preventDefault() {}, stopPropagation() {} };
    pick('c:worker-1/w-bash').props.onKeyDown(escape);
    closed('c:worker-1/w-bash');

    const close = find(
      pick('c:worker-1/w-read'),
      (n) => n.type === 'button' && n.props['aria-label'] === zh('runs.detail.close'),
    );
    close.props.onClick();
    closed('c:worker-1/w-read');
  });

  it('opens the detail over a narrow table when the highlighted row is clicked', () => {
    const h = now();
    find(h.value, (n) => n.props.className === 'rpg').props.ref({
      clientWidth: 720,
      clientHeight: 600,
    });
    h.render();
    const detail = () =>
      nodes(h.value).find((n) => typeof n.type === 'function' && n.type.name === 'CallDetail');
    const lit = table(h.value).props.selected;
    expect(lit).not.toBeNull();
    expect(detail()).toBeUndefined();

    vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
    const grid = mount(() => CallTable(table(h.value).props));
    find(grid.value, (n) => n.props['data-key'] === lit).props.onClick();
    h.render();
    expect(table(h.value).props.selected).toBe(lit);
    expect(detail()!.props.over).toBe(true);
  });
});

describe('runs history', () => {
  const RANGE = { from: NOW - 3_600_000, to: null };
  const history = () =>
    mount(() =>
      RunsView({ projectId: 'project-a', sessions: mock.sessions, view: 'history', range: RANGE }),
    );

  it('reads the range from the project trace and lists its sessions', () => {
    const h = history();
    expect(mock.traceReads.at(-1)).toEqual({
      projectId: 'project-a',
      window: { ...RANGE, bucketMs: HISTORY_BUCKET_MS },
    });
    const { props } = table(h.value);
    expect(props.view).toBe('history');
    expect(props.forest.adhoc.map((n: any) => n.id)).toEqual([
      'worker-1',
      'worker-done',
      'native:claude:older',
    ]);
    expect(props.onRespond).toBeUndefined();
    const strip = text(figures(h.value));
    expect(strip).toContain('调用12');
    expect(strip).toContain('失败216.7%');
    expect(strip).toContain('中位时长—');
    expect(strip).toContain('tokens1k');
    expect(nodes(h.value).some((n) => n.props.type === 'checkbox')).toBe(false);
  });

  it('reads the calls of a session once its row is picked', () => {
    const h = history();
    expect(mock.spanReads.at(-1)).toEqual([]);
    const session = rowsOf(h.value).find((r) => r.type === 'session' && r.session === 'worker-1')!;
    table(h.value).props.onSelect(session);
    h.render();
    expect(mock.spanReads.at(-1)).toEqual(['worker-1']);
    expect(table(h.value).props.forest.adhoc[0].calls.map((c: RunCall) => c.id)).toEqual([
      'w-read',
      'w-bash',
      'w-edit',
    ]);
  });
});
