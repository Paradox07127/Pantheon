import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { ChangeStory, Review, ReviewFinding, Session } from '@pantheon/domain';
import type {
  SessionGates,
  SessionGatesHistory,
  SessionPreflight,
  WorkbenchSession,
} from '@pantheon/protocol';
import type { FeedbackItem } from '@/data/feedback';
import { type HookHost, find, mount, named, nodes, text, unmountAll } from './web-hook-host.js';
import { zh } from './i18n-setup.js';

const mock = vi.hoisted(() => ({
  board: {} as any,
  preflight: null as SessionPreflight | null,
  preflightError: null as string | null,
  gates: null as SessionGates | null,
  history: null as SessionGatesHistory | null,
  feedback: {} as Record<string, FeedbackItem[]>,
  reloads: 0,
  stories: { read: [] as ChangeStory[] | null, error: null as string | null, reloads: 0 },
  toasts: [] as unknown[],
}));
vi.mock('@/components/Toast', async (actual) => ({
  ...(await actual<object>()),
  toast: (options: unknown) => {
    mock.toasts.push(options);
    return 'toast';
  },
}));
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { useId: 'story' }),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({
  useShell: Object.assign((selector: any) => selector({}), { getState: () => ({}) }),
}));
vi.mock('@/data/feedback', async (actual) => ({
  ...(await actual<object>()),
  useFeedback: Object.assign((selector: any) => selector({ items: mock.feedback }), {
    getState: () => ({
      clear: (sessionId: string, ids: readonly string[]) => {
        mock.feedback[sessionId] = (mock.feedback[sessionId] ?? []).filter(
          (item) => !ids.includes(item.id),
        );
      },
    }),
  }),
}));
vi.mock('@/data/workbench-sessions', async (actual) => ({
  ...(await actual<object>()),
  useSessionDiff: () => ({ data: null, error: null, reload: () => {} }),
}));
vi.mock('@/data/session-panel', async (actual) => ({
  ...(await actual<object>()),
  useSessionGates: () => ({ data: mock.gates, error: null, reload: () => {} }),
  useSessionReviews: () => ({ data: [], error: null, reload: () => {} }),
  useSessionPreflight: () => ({
    data: mock.preflight,
    error: mock.preflightError,
    reload: () => void mock.reloads++,
  }),
  useSessionGatesHistory: () => ({ data: mock.history, error: null, reload: () => {} }),
}));
vi.mock('@/data/change-story', async (actual) => ({
  ...(await actual<object>()),
  useChangeStories: () => ({
    read: mock.stories.read,
    error: mock.stories.error,
    reload: () => void mock.stories.reloads++,
  }),
}));
vi.mock('@/data/facts-read', async (actual) => ({
  ...(await actual<object>()),
  useFactsRead: () => ({
    read: null,
    error: null,
    loading: false,
    unavailable: false,
    reload() {},
  }),
}));
import { t } from '@/i18n';
import { SessionInspector } from '@/screens/sessions/SessionsScreen';
import { ChecksTab, MergeBar, ReviewTab } from '@/screens/sessions/panel';

const listed: WorkbenchSession = {
  id: 'session-a',
  created_at: '2026-11-03T00:00:00.000Z',
  title: 'Release notes',
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: 'workspace-a',
  workspace_kind: 'linked_worktree',
  state: 'ready',
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-11-03T00:00:00.000Z',
  changes: null,
  merge: null,
};
const session: Session = {
  id: 'session-a',
  revision: 4,
  project_id: 'project-a',
  runtime: 'claude',
  state: 'open',
  turn_count: 1,
  workspace_id: 'workspace-a',
};
const preflight = (extra: Partial<SessionPreflight> = {}): SessionPreflight => ({
  target_branch: 'release',
  source_root: '/repo',
  commit_count: 3,
  files_changed: 5,
  worktree_clean: true,
  source_clean: true,
  conflicts: { state: 'none' },
  gate: { configured_total: 2, last: 'passed' },
  can_merge: true,
  ...extra,
});
const passed: SessionGates = {
  configured: true,
  running: false,
  last: {
    commit: 'abcdef1234567890',
    checked_at: 1,
    results: [
      { name: 'Lint', exit_code: 0, timed_out: false, output_tail: '' },
      { name: 'Unit tests', exit_code: 0, timed_out: false, output_tail: '' },
    ],
  },
};

const blocked = (key: string) => zh(`sessions.panel.blocked.${key}`);
const rerun = zh('sessions.mergeBar.rerun');

let commands: { type: string; input: unknown }[];
let bridge: Record<string, ReturnType<typeof vi.fn>>;
let tabs: string[];

beforeEach(() => {
  commands = [];
  tabs = [];
  mock.preflight = preflight();
  mock.preflightError = null;
  mock.gates = passed;
  mock.history = null;
  mock.feedback = {};
  mock.reloads = 0;
  mock.stories = { read: [], error: null, reloads: 0 };
  mock.toasts = [];
  mock.board = {
    board: {
      cursor: 1,
      sessions: [session],
      session_turns: [],
      projects: [],
      workspaces: [{ id: 'workspace-a', source: '/repo', path: '/work/worktrees/release-notes' }],
    },
    events: [],
    status: { state: 'live' },
    refresh() {},
  };
  const ok = async () => ({ ok: true, value: null });
  bridge = {
    command: vi.fn(async (command: any) => {
      commands.push(command);
      return { ok: true, value: {} };
    }),
    query: vi.fn(ok),
    revealPath: vi.fn(ok),
  };
  vi.stubGlobal('window', {
    pantheon: bridge,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

let inspectorHost: HookHost<any>;
/** The merge bar of the inspector, rendered with the props the inspector gives it on each render. */
function bar(row: WorkbenchSession = listed, from: Session = session) {
  inspectorHost = mount(() =>
    SessionInspector({
      sessionId: 'session-a',
      listed: row,
      session: from,
      panels: ['changes'],
      onOpen: (tab) => tabs.push(tab),
      onClose() {},
      onView: () => {},
    }),
  );
  return mount(() => {
    const element = named(inspectorHost.value, 'MergeBar');
    return (element.type as (props: unknown) => ReactNode)(element.props);
  });
}
const merge = (h: HookHost<any>): ReactElement<any> =>
  find(h.value, (n) => n.type === 'button' && n.props.className === 'btn pri');
const described = (h: HookHost<any>, button: ReactElement<any>) =>
  text(find(h.value, (n) => n.props.id === button.props['aria-describedby']));
const dialog = (h: HookHost<any>) =>
  mount(() => {
    const element = named(h.value, 'MergeDialog');
    return (element.type as (props: unknown) => ReactNode)(element.props);
  });
/** Hands a fresh preflight read to the inspector and renders the bar and its dialog again. */
const reread = (next: SessionPreflight, h: HookHost<any>, d: HookHost<any>) => {
  mock.preflight = next;
  inspectorHost.render();
  h.render();
  d.render();
};
const confirmButton = (d: HookHost<any>): ReactElement<any> =>
  find(d.value, (n) => n.type === 'button' && text(n) === zh('sessions.panel.mergeDialog.merge'));
const opensSource = (h: HookHost<any>) =>
  nodes(h.value).find(
    (n) => n.type === 'button' && n.props['aria-label'] === zh('sessions.panel.merge.openSource'),
  );
const gateButton = (h: HookHost<any>): ReactElement<any> =>
  find(
    h.value,
    (n) =>
      n.type === 'button' &&
      String(n.props['aria-label']).startsWith(
        zh('sessions.panel.merge.checkStatus').split('{')[0]!,
      ),
  );

describe('merge bar blocked', () => {
  it('turns the merge button off for a dirty source and offers to open it', async () => {
    mock.preflight = preflight({
      source_clean: false,
      conflicts: { state: 'none' },
      can_merge: false,
      blocked_reason: 'source_dirty',
    });
    const h = bar();
    const button = merge(h);
    expect(button.props['aria-disabled']).toBe(true);
    expect(described(h, button)).toBe(blocked('sourceDirty'));
    opensSource(h)!.props.onClick();
    await h.flush();
    expect(bridge.revealPath).toHaveBeenCalledWith('/repo');
  });
});

describe('merge bar gate', () => {
  it('shows the passed gates of the configured total and opens the checks tab', () => {
    mock.gates = {
      ...passed,
      last: {
        ...passed.last!,
        results: [
          passed.last!.results[0]!,
          { name: 'Unit tests', exit_code: 1, timed_out: false, output_tail: '' },
        ],
      },
    };
    mock.preflight = preflight({ gate: { configured_total: 3, last: 'failed' } });
    const checks = gateButton(bar());
    expect(text(checks)).toContain('1 通过，1 失败，1 跳过');
    checks.props.onClick();
    expect(tabs).toEqual(['checks']);
  });
});

describe('merge dialog', () => {
  it('sends the merge command once on confirm', async () => {
    const h = bar();
    merge(h).props.onClick();
    await h.flush();
    expect(commands).toEqual([]);
    const d = dialog(h);
    reread(preflight(), h, d);
    confirmButton(d).props.onClick();
    await d.flush();
    await h.flush();
    expect(named(h.value, 'MergeDialog').props.open).toBe(false);
    expect(commands).toMatchObject([
      { type: 'session.merge', input: { session_id: 'session-a' }, expected_revision: 4 },
    ]);
  });

  it('turns merge off and asks to reopen once the preflight differs from the one confirmed', async () => {
    const h = bar();
    merge(h).props.onClick();
    await h.flush();
    const d = dialog(h);
    reread(preflight(), h, d);
    reread(preflight({ commit_count: 4 }), h, d);
    expect(confirmButton(d).props.disabled).toBe(true);
    expect(text(find(d.value, (n) => n.props.role === 'alert'))).toBe(
      zh('sessions.panel.mergeDialog.changed'),
    );
    expect(text(d.value)).toContain('3');
    confirmButton(d).props.onClick();
    await d.flush();
    expect(commands).toEqual([]);
  });

  it('keeps landing on when another session changed the same files, lists them from the refusal and lands anyway', async () => {
    const message =
      'Shared paths: notes.txt (s2: Edit notes). To land anyway, pass the confirmed paths in allow_shared_paths.';
    const shared = preflight({
      can_merge: false,
      blocked_reason: 'shared_paths',
      blocked_message: message,
    });
    mock.preflight = shared;
    bridge.command = vi.fn(async (command: any) => {
      commands.push(command);
      return commands.length > 1
        ? { ok: true, value: {} }
        : {
            ok: false,
            error: {
              code: 'shared_paths',
              message,
              details: {
                paths: [{ path: 'notes.txt', sessions: [{ id: 's2', title: 'Edit notes' }] }],
              },
            },
          };
    });
    const h = bar({ ...listed, workspace_kind: 'in_place', lands: true });
    const button = merge(h);
    expect(button.props['aria-disabled']).toBeFalsy();
    expect(described(h, button)).toBe(zh('data.reason.sharedPaths'));
    button.props.onClick();
    await h.flush();
    const d = dialog(h);
    reread({ ...shared }, h, d);
    const confirm = (label: string): ReactElement<any> =>
      find(d.value, (n) => n.type === 'button' && text(n) === zh(label));
    expect(confirm('sessions.panel.mergeDialog.land').props.disabled).toBe(false);
    confirm('sessions.panel.mergeDialog.land').props.onClick();
    await d.flush();
    const files = find(d.value, (n) => n.type === 'dl' && text(n).includes('notes.txt'));
    expect(text(files)).toBe('notes.txtEdit notes');
    expect(text(d.value)).not.toContain('allow_shared_paths');
    confirm('sessions.panel.mergeDialog.landAnyway').props.onClick();
    await d.flush();
    expect(commands.map((c: any) => c.input)).toEqual([
      { session_id: 'session-a' },
      { session_id: 'session-a', allow_shared_paths: ['notes.txt'] },
    ]);
  });
});

describe('merge bar readiness', () => {
  const head = 'fedcba9876543210';
  /** The merge bar alone, given the worktree's current commit. */
  const alone = (extra: Record<string, unknown> = {}) =>
    mount(() =>
      MergeBar({
        sessionId: 'session-a',
        revision: 4,
        live: true,
        merging: false,
        preflight: mock.preflight,
        onPreflight: () => void mock.reloads++,
        gates: mock.gates,
        branch: 'main',
        source: 'Release notes',
        onChecks() {},
        listed,
        head: passed.last!.commit,
        ...extra,
      }),
    );
  const button = (h: HookHost<any>, said: string): ReactElement<any> =>
    find(h.value, (n) => n.type === 'button' && text(n) === said);

  it('turns merge off beside the reason when the gates ran on an earlier commit, and reruns them', async () => {
    mock.preflight = preflight({ gate: { configured_total: 2, last: 'stale' } });
    const h = alone({ head });
    const off = merge(h);
    expect(off.props['aria-disabled']).toBe(true);
    expect(off.props.onClick).toBeUndefined();
    expect(described(h, off)).toBe(zh('sessions.mergeBar.earlierCommit'));
    expect(text(h.value)).toContain('abcdef1');
    expect(nodes(h.value).some((n) => n.type === 'span' && n.props.hidden)).toBe(false);
    button(h, rerun).props.onClick();
    await h.flush();
    expect(commands).toMatchObject([
      { type: 'session.gates.run', input: { session_id: 'session-a' }, expected_revision: 4 },
    ]);
    expect(mock.reloads).toBe(1);
  });

  it('says the merge meets no conflicts, lists the conflicting files on demand, and leaves an unknown state out', async () => {
    expect(text(find(alone().value, (n) => n.props.className === 'ss-mb-cf'))).toBe('冲突无');
    mock.preflight = preflight({ conflicts: { state: 'conflicts', files: ['a.ts', 'b/c.ts'] } });
    const h = alone();
    const row = () =>
      find(h.value, (n) => n.type === 'button' && n.props.className === 'ss-gate ss-mb-cf');
    expect(text(row())).toBe('冲突2 个文件');
    expect(row().props['aria-expanded']).toBe(false);
    expect(() => find(h.value, (n) => n.props.className === 'ss-mb-cfl')).toThrow();
    row().props.onClick();
    await h.flush();
    expect(row().props['aria-expanded']).toBe(true);
    const files = find(h.value, (n) => n.props.className === 'ss-mb-cfl');
    expect(
      nodes(files)
        .filter((n) => n.type === 'li')
        .map((n) => text(n)),
    ).toEqual(['a.ts', 'b/c.ts']);
    mock.preflight = preflight({ conflicts: { state: 'unknown' } });
    expect(text(alone().value)).not.toContain(zh('sessions.mergeBar.conflicts'));
  });
});

describe('checks tab rerun of the failed commands', () => {
  const failing: SessionGates = {
    ...passed,
    last: {
      ...passed.last!,
      results: [
        passed.last!.results[0]!,
        { name: 'Unit tests', exit_code: 1, timed_out: false, output_tail: '' },
      ],
    },
  };
  const tab = (gates: SessionGates, reload = () => {}) =>
    mount(() =>
      ChecksTab({
        sessionId: 'session-a',
        revision: 4,
        gates: { data: gates, error: null, reload },
        readOnly: false,
        projectId: null,
        merging: false,
        busy: false,
        attached: new Set<string>(),
        onAttach() {},
        onRun() {},
        onSettings() {},
      }),
    );
  const onlyFailed = (h: HookHost<any>) =>
    nodes(h.value).find(
      (n) => n.type === 'button' && text(n) === zh('sessions.panel.checks.rerunFailed'),
    );

  it('reruns only the failed commands, offered only after a failure', async () => {
    expect(onlyFailed(tab(passed))).toBeUndefined();
    const reload = vi.fn();
    const h = tab(failing, reload);
    onlyFailed(h)!.props.onClick();
    await h.flush();
    expect(commands).toMatchObject([
      {
        type: 'session.gates.run',
        input: { session_id: 'session-a', only_failed: true },
        expected_revision: 4,
      },
    ]);
    expect(reload).toHaveBeenCalledOnce();
  });
});

const finding = (extra: Partial<ReviewFinding> = {}): ReviewFinding => ({
  id: 'finding-a',
  review_id: 'review-a',
  runtime: 'codex',
  round: 1,
  location: 'src/gone.ts:9',
  quote: 'return answer;',
  evidence: 'the line was removed',
  impact: 'Returns the wrong answer',
  status: 'open',
  blocking: false,
  ...extra,
});
const review = (extra: Partial<Review> = {}): Review => ({
  id: 'review-a',
  revision: 3,
  project_id: 'project-a',
  session_id: 'session-a',
  round: 1,
  runtimes: ['codex'],
  state: 'completed',
  findings: [finding()],
  session_ids: [],
  ...extra,
});

describe('review tab', () => {
  const reviews = { data: null as Review[] | null, error: null, reload: vi.fn() };
  const tab = () =>
    mount(() =>
      ReviewTab({
        sessionId: 'session-a',
        runtime: 'claude',
        reviews,
        files: [],
        readOnly: false,
        attached: new Set(),
        onAttach() {},
      }),
    );
  beforeEach(() => {
    reviews.data = [];
    reviews.reload = vi.fn();
  });

  const outcomeName = {
    fixed: () => t({ id: 'sessions.model.finding.fixed', defaultMessage: 'Fixed' }),
    intentional: () =>
      t({ id: 'sessions.model.finding.intentional', defaultMessage: 'Intentional' }),
    not_worth_it: () =>
      t({ id: 'sessions.model.finding.notWorthIt', defaultMessage: 'Not worth it' }),
    wrong: () => t({ id: 'sessions.model.finding.wrong', defaultMessage: 'Wrong' }),
  };
  const resolveControl = (
    h: HookHost<any>,
    outcome: keyof typeof outcomeName,
    impact: string,
  ): ReactElement<any> =>
    find(
      h.value,
      (n) =>
        n.props['aria-label'] ===
        t(
          { id: 'sessions.panel.review.resolveLabel', defaultMessage: '{outcome}: {impact}' },
          { outcome: outcomeName[outcome](), impact },
        ),
    );

  it('marks a finding that has no place in the diff fixed, intentional, not worth it or wrong', async () => {
    reviews.data = [review()];
    const h = tab();
    for (const outcome of ['fixed', 'intentional', 'not_worth_it', 'wrong'] as const)
      expect(text(resolveControl(h, outcome, 'Returns the wrong answer'))).toBe(
        outcomeName[outcome](),
      );
    resolveControl(h, 'intentional', 'Returns the wrong answer').props.onClick();
    await h.flush();
    expect(commands).toMatchObject([
      {
        type: 'review.finding.resolve',
        input: { review_id: 'review-a', finding_id: 'finding-a', outcome: 'intentional' },
        expected_revision: 3,
      },
    ]);
    expect(reviews.reload).toHaveBeenCalled();
    reviews.data = [review({ revision: 4 })];
    h.render();
    resolveControl(h, 'not_worth_it', 'Returns the wrong answer').props.onClick();
    await h.flush();
    expect(commands[1]).toMatchObject({ input: { outcome: 'not_worth_it' }, expected_revision: 4 });
  });
});
