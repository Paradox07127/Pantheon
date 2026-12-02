import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { ProjectBranch, RepoBlame, RepoCompare, WorkbenchSession } from '@pantheon/protocol';
import { find, mount, nodes, text, unmountAll } from './web-hook-host.js';

const mock = vi.hoisted(() => ({ board: {} as any, shell: {} as any }));
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({
  useShell: Object.assign((selector: any) => selector(mock.shell), {
    getState: () => mock.shell,
    setState: (patch: object) => Object.assign(mock.shell, patch),
  }),
  resolveTheme: () => 'light',
}));
// The repository reads, each landed with what the test sets.
const reads = vi.hoisted(() => {
  const landed = <T>(data: T, error: string | null = null) => ({
    read: data,
    loading: false,
    stale: false,
    unavailable: false,
    error,
    reload: vi.fn(),
  });
  return {
    landed,
    log: landed(null) as unknown,
    diff: landed(null) as unknown,
    after: landed(null) as unknown,
    blame: landed(null) as unknown,
    history: landed(null) as unknown,
    compare: landed(null) as unknown,
    branches: landed(null) as unknown,
    useRepoLog: vi.fn(),
    useRepoCommitDiff: vi.fn(),
    useRepoCommitAfter: vi.fn(),
    useRepoBlame: vi.fn(),
    useRepoFileHistory: vi.fn(),
    useRepoCompare: vi.fn(),
    useRepoBranches: vi.fn(),
  };
});
vi.mock('@/data/repo', async (actual) => ({
  ...(await actual<object>()),
  useRepoLog: reads.useRepoLog,
  useRepoCommitDiff: reads.useRepoCommitDiff,
  useRepoCommitAfter: reads.useRepoCommitAfter,
  useRepoBlame: reads.useRepoBlame,
  useRepoFileHistory: reads.useRepoFileHistory,
  useRepoCompare: reads.useRepoCompare,
  useRepoBranches: reads.useRepoBranches,
}));
import { BranchCompare } from '@/screens/changes/BranchCompare';
import { CommitAttribution } from '@/screens/changes/CommitAttribution';
import { FileHistory } from '@/screens/changes/FileHistory';
import { zh, zhf } from './i18n-setup.js';

const NOW = Date.UTC(2026, 10, 3, 12);
const sha = (n: number) => n.toString(16).padStart(40, '0');
const sessions = [
  { id: 'refund-list', title: 'Refund front-end list', state: 'idle', waiting: 0 },
] as unknown as WorkbenchSession[];

beforeEach(() => {
  for (const key of ['log', 'diff', 'after', 'blame', 'history', 'compare', 'branches'] as const)
    reads[key] = reads.landed(null);
  const hooks = {
    useRepoLog: 'log',
    useRepoCommitDiff: 'diff',
    useRepoCommitAfter: 'after',
    useRepoBlame: 'blame',
    useRepoFileHistory: 'history',
    useRepoCompare: 'compare',
    useRepoBranches: 'branches',
  } as const;
  for (const [hook, key] of Object.entries(hooks)) {
    reads[hook as keyof typeof hooks].mockReset();
    reads[hook as keyof typeof hooks].mockImplementation((projectId: string | null) =>
      projectId === null ? reads.landed(null) : reads[key],
    );
  }
  mock.board = {
    board: { cursor: 1, projects: [], sessions: [], workspaces: [], session_turns: [] },
    reads: {},
    events: [],
    status: { state: 'live' },
    resync: 0,
  };
  mock.shell = { openSession: vi.fn() };
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('navigator', { userAgent: 'Macintosh' });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

const classed = (tree: unknown, className: string) =>
  nodes(tree as ReactNode).filter((n) => n.props.className === className);

const fileHistory = (over: Partial<Parameters<typeof FileHistory>[0]> = {}) => {
  const props = {
    projectId: 'alpha',
    path: 'src/refunds.ts',
    at: sha(1),
    sessions,
    onOpenCommit: vi.fn(),
    onOpenFile: vi.fn(),
    onBack: vi.fn(),
    ...over,
  };
  return { props, host: mount(() => FileHistory(props)) };
};

describe('file blame', () => {
  const blame: RepoBlame = {
    path: 'src/refunds.ts',
    sha: sha(1),
    text: 'one\ntwo\nthree\nfour\n',
    truncated: false,
    chunks: [
      { start: 1, count: 2, sha: sha(3), author: 'Mei', at: NOW - 86_400_000 },
      {
        start: 3,
        count: 2,
        sha: sha(1),
        author: 'Ana',
        at: NOW - 3_600_000,
        session_id: 'refund-list',
      },
    ],
    pending: [{ session_id: 'refund-list', ranges: [{ start: 4, count: 1 }] }],
  };

  it('shows each run of lines with its commit, author and attribution, and picks a commit from its SHA', () => {
    reads.blame = reads.landed(blame);
    const { props, host } = fileHistory();
    const chunks = classed(host.value, 'chf-chunk');
    expect(chunks).toHaveLength(2);
    expect(classed(chunks[0], 'chf-code').map((n) => text(n))).toEqual(['one', 'two']);
    expect(classed(chunks[1], 'chf-code').map((n) => text(n))).toEqual(['three', 'four']);
    const [older, newer] = chunks.map((c) => find(c, (n) => n.props.className === 'chf-who'));
    expect(text(older)).toContain('Mei');
    expect(text(newer)).toContain('Ana');
    const shaButton = find(older, (n) => n.type === 'button');
    expect(text(shaButton)).toBe(sha(3).slice(0, 7));
    shaButton.props.onClick();
    expect(props.onOpenCommit).toHaveBeenCalledWith(sha(3));
    const attributed = (c: ReactElement) =>
      find(c, (n) => n.type === CommitAttribution).props.commit;
    expect(attributed(older!).session_id).toBeUndefined();
    expect(attributed(newer!).session_id).toBe('refund-list');
  });
});
describe('branch compare', () => {
  const branch = (name: string, commit_time: number, checked_out = false): ProjectBranch => ({
    name,
    sha: sha(commit_time),
    commit_time,
    checked_out,
  });
  // Newest commit first, as project.branches lists them.
  const branches = [
    branch('pantheon/refund-list', 30),
    branch('main', 20, true),
    branch('docs', 10),
  ];
  const compared: RepoCompare = {
    source: '/repo',
    from_sha: sha(20),
    to_sha: sha(30),
    files: [
      { path: 'src/refunds.ts', status: 'modified', additions: 3, deletions: 1 },
      { path: 'src/list.ts', status: 'added', additions: 9, deletions: 0 },
      { path: 'src/api.ts', status: 'modified', additions: 1, deletions: 1 },
    ],
    hunks: [
      {
        id: 'H1',
        file: 'src/refunds.ts',
        header: '@@ -1,2 +1,4 @@',
        old_start: 1,
        old_lines: 2,
        new_start: 1,
        new_lines: 4,
        text: '+a\n-b',
      },
      {
        id: 'H2',
        file: 'src/list.ts',
        header: '@@ -0,0 +1,9 @@',
        old_start: 0,
        old_lines: 0,
        new_start: 1,
        new_lines: 9,
        text: '+c',
      },
    ],
    truncated: false,
    merge_base: sha(20),
    ahead: 4,
    behind: 2,
    conflicts: [{ path: 'src/api.ts', line: 12, base_lines: ['a'], head_lines: ['b'] }],
    previewed_at: NOW,
    single_owner_files: 1,
  };
  const compare = () => mount(() => BranchCompare({ projectId: 'alpha' }));
  const fact = (tree: unknown, name: string) =>
    text(find(tree as ReactNode, (n) => n.props['data-fact'] === name));

  it('shows ahead, behind, conflicts and the files only this branch changes as repo.compare gives them', () => {
    reads.branches = reads.landed(branches);
    reads.compare = reads.landed(compared);
    const tree = compare().value;
    expect(fact(tree, 'ahead')).toContain('4');
    expect(fact(tree, 'behind')).toContain('2');
    expect(fact(tree, 'conflicts')).toContain('1');
    expect(fact(tree, 'single')).toContain('1');
    expect(fact(tree, 'shared')).toContain('2');
    const conflicts = classed(tree, 'chb-conflict');
    expect(conflicts.map((c) => text(c))).toEqual([expect.stringContaining('src/api.ts')]);
    expect(text(conflicts[0])).toContain(zhf('changes.commits.compare.line', { line: 12 }));
    expect(text(tree)).not.toContain(zh('changes.commits.compare.noConflicts'));
  });
});
