import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SignalIssues } from '@pantheon/protocol';
import { mount, nodes, text, unmountAll } from './web-hook-host.js';

const mock = vi.hoisted(() => ({
  board: {} as any,
  queries: [] as {
    method: string;
    kinds?: ReadonlySet<string>;
    valid?: (value: unknown) => boolean;
  }[],
  answers: {} as Record<string, { read: unknown; error: string | null }>,
  reload: () => {},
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
  runCommand: vi.fn(async () => ({ ok: true, value: {} })),
}));
vi.mock('@/data/project-read', async (actual) => ({
  ...(await actual<object>()),
  useProjectQuery: (
    method: string,
    _projectId: string | null,
    valid: (value: unknown) => boolean,
    _extra: unknown,
    options?: { kinds?: ReadonlySet<string> },
  ) => {
    mock.queries.push({ method, kinds: options?.kinds, valid });
    const answer = mock.answers[method] ?? { read: null, error: null };
    return { ...answer, loading: false, unavailable: false, stale: false, reload: mock.reload };
  },
}));
vi.mock('@/data/project-plan', () => ({
  useProjectPlan: () => ({ read: null, error: null, loading: false, reload() {} }),
}));
vi.mock('@/data/projects-summary', () => ({
  useProjectsSummary: () => ({ data: [], loading: false, error: null }),
}));
vi.mock('@/data/project-overlap', () => ({
  useProjectOverlap: () => ({ read: null, error: null, reload() {} }),
}));
import { runCommand } from '@/data/commands';
import { SignalsCard } from '@/screens/project/SignalsCard';
import { zh } from './i18n-setup.js';

type Issue = SignalIssues['issues'][number];

const NOW = Date.parse('2026-11-20T12:00:00.000Z');
const MINUTE = 60_000;

const issueOf = (extra: Partial<Issue> = {}): Issue => ({
  id: 's1',
  revision: 1,
  project_id: 'alpha',
  source: 'gate_repeat',
  fingerprint: 'fp',
  title: 'test: Error: broken',
  state: 'open',
  count: 2,
  first_seen: NOW - 60 * MINUTE,
  last_seen: NOW - 5 * MINUTE,
  opened_at: NOW - 30 * MINUTE,
  samples: [{ at: NOW - 5 * MINUTE, text: 'Error: broken\n  at line 1' }],
  ...extra,
});

const answer = (issues: Issue[], error: string | null = null) => {
  mock.answers['project.signals'] = { read: { issues }, error };
};

const card = () => mount(() => SignalsCard({ projectId: 'alpha' }) as ReactElement | null);
const all = (tree: unknown) => nodes(tree as ReactElement);
const rows = (tree: unknown) => all(tree).filter((n) => n.type === 'li');
const button = (tree: unknown, name: string) =>
  all(tree).find((n) => n.type === 'button' && text(n) === name);
const resolveButton = (tree: unknown) => button(tree, zh('project.signals.resolve'));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  mock.board = {
    board: { cursor: 1, projects: [], sessions: [], workspaces: [], session_turns: [] },
    events: [],
    reads: {},
    status: { state: 'live' },
    resync: 0,
  };
  mock.queries = [];
  mock.answers = {};
  mock.reload = () => {};
  vi.mocked(runCommand).mockClear();
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});

describe('the signals card', () => {
  it('lists escalated, then open, then resolved, each newest first', () => {
    answer([
      issueOf({ id: 'r-old', title: 'resolved old', state: 'resolved', last_seen: NOW - 50 }),
      issueOf({ id: 'o-old', title: 'open old', state: 'open', last_seen: NOW - 40 }),
      issueOf({ id: 'e', title: 'escalated', state: 'escalated', last_seen: NOW - 100 }),
      issueOf({ id: 'r-new', title: 'resolved new', state: 'resolved', last_seen: NOW - 1 }),
      issueOf({ id: 'o-new', title: 'open new', state: 'open', last_seen: NOW - 2 }),
    ]);
    expect(rows(card().value).map((row) => row.props['aria-label'])).toEqual([
      'escalated',
      'open new',
      'open old',
      'resolved new',
      'resolved old',
    ]);
  });

  it('marks an issue resolved through project.signal.resolve and reads again', async () => {
    const reload = vi.fn();
    mock.reload = reload;
    answer([issueOf()]);
    const h = card();
    resolveButton(h.value)!.props.onClick();
    await h.flush();
    expect(runCommand).toHaveBeenCalledWith(
      'project.signal.resolve',
      { project_id: 'alpha', issue_id: 's1' },
      null,
    );
    expect(reload).toHaveBeenCalled();
  });
});
