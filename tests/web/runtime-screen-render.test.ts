import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionTrace, WorkbenchSession } from '@pantheon/protocol';
import { find, named, nodes, text, mount, unmountAll } from './web-hook-host.js';
import { zh } from './i18n-setup.js';

const mock = vi.hoisted(() => ({
  snapshot: [] as { id: string; spawned_by?: { session_id: string } }[],
  spans: new Map() as ReadonlyMap<string, unknown[]>,
  openSession: (_id: string) => {},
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
  useRunSpans: () => mock.spans,
  useProjectTrace: () => ({ data: null, loading: false, stale: false, error: null, reload() {} }),
  useTraceTick: () => 0,
}));
vi.mock('@/data/commands', () => ({ runCommand: vi.fn(async () => ({ ok: true, value: null })) }));
vi.mock('@/data/needs-you', async (actual) => ({
  ...(await actual<object>()),
  useNeedsYou: () => ({ items: [], loading: false, error: null, reload() {} }),
}));
vi.mock('@/store', () => {
  const state = { openSession: (id: string) => mock.openSession(id) };
  return { useShell: Object.assign((selector: any) => selector(state), { getState: () => state }) };
});
import { runCommand } from '@/data/commands';
import { RunsView } from '@/screens/runtime/RuntimeScreen';

type Span = SessionTrace['spans'][number];

const NOW = Date.UTC(2026, 10, 7, 12);

const span = (id: string, extra: Partial<Span> = {}): Span => ({
  id,
  parent: 'turn-1',
  turn: 'turn-1',
  kind: 'tool',
  name: 'Write',
  start: NOW - 50_000,
  end: NOW - 40_000,
  status: 'ok',
  timing: 'daemon',
  ...extra,
});

const listed = (id: string, extra: Partial<WorkbenchSession> = {}): WorkbenchSession => ({
  id,
  created_at: new Date(NOW - 60_000).toISOString(),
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

const SESSIONS = [listed('lead-1', { title: 'lead' }), listed('worker-1'), listed('worker-2')];
const STARTED = [
  { id: 'worker-1', spawned_by: { session_id: 'lead-1' } },
  { id: 'worker-2', spawned_by: { session_id: 'lead-1' } },
];

const TRACED = new Map([
  ['lead-1', [span('lead-board', { name: 'update_board' })]],
  ['worker-1', [span('worker-write'), span('worker-commit', { name: 'commit' })]],
  ['worker-2', [span('other-write')]],
]);

let sessions: WorkbenchSession[] | null;
const runs = () => mount(() => RunsView({ projectId: 'project-a', sessions }));
beforeEach(() => {
  sessions = SESSIONS;
  mock.snapshot = STARTED;
  mock.spans = TRACED;
  mock.openSession = vi.fn();
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const stats = (tree: unknown) =>
  find(tree as any, (n) => n.props['aria-label'] === zh('runs.page.figures'));
const table = (tree: unknown) => named(tree as any, 'CallTable');
describe('runtime stats', () => {
  it('shows the stats as loading, not as zero, until every trace is read', () => {
    let spans: ReadonlyMap<string, unknown[]> = new Map();
    mock.spans = spans;
    const h = mount(() => {
      mock.spans = spans;
      return RunsView({ projectId: 'project-1', sessions });
    });
    expect(stats(h.value).props['aria-busy']).toBe(true);
    expect(text(stats(h.value))).not.toMatch(/\d/);
    spans = new Map([...TRACED].slice(0, 1));
    h.render();
    expect(stats(h.value).props['aria-busy']).toBe(true);
    expect(text(stats(h.value))).not.toMatch(/\d/);
    spans = TRACED;
    h.render();
    expect(stats(h.value).props['aria-busy']).toBeUndefined();
    expect(text(stats(h.value))).toContain('调用4');
  });
});

describe('runs controls', () => {
  it("answers an approval at the approval's revision", async () => {
    sessions = [
      listed('lead-1', {
        state: 'waiting',
        waiting: 1,
        waiting_kind: 'approval',
        waiting_request: { id: 'approval-1', revision: 3, tool: 'Bash', detail: 'pnpm test' },
      }),
    ];
    mock.snapshot = [];
    const h = runs();
    table(h.value).props.onRespond('approval-1', 'approve');
    await vi.waitFor(() =>
      expect(runCommand).toHaveBeenCalledWith(
        'approval.respond',
        { approval_id: 'approval-1', decision: 'approve' },
        3,
      ),
    );
  });
});

describe('runtime screen entry', () => {
  it('shows bars until the session list is read, then the sessions', () => {
    const skeleton = (tree: unknown) =>
      nodes(tree as any).some((n) => typeof n.type === 'function' && n.type.name === 'Skeleton');
    sessions = null;
    const h = runs();
    expect(skeleton(h.value)).toBe(true);
    sessions = SESSIONS;
    h.render();
    expect(skeleton(h.value)).toBe(false);
    expect(table(h.value).props.forest.trees).toHaveLength(1);
  });
});
