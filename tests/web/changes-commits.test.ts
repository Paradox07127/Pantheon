import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LandingDiff, RepoCommit, WorkbenchSession } from '@pantheon/protocol';
import { Tabs } from '../../apps/web/node_modules/@base-ui/react/tabs';
import { find, mount, nodes, text, unmountAll } from './web-hook-host.js';

const mock = vi.hoisted(() => ({ board: {} as any, shell: {} as any }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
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
    log: (_projectId: string | null, _limit: number, _skip: number, _ref?: string): unknown =>
      landed(null),
    diff: landed(null) as unknown,
    after: landed(null) as unknown,
    useRepoLog: vi.fn(),
    useRepoCommitDiff: vi.fn(),
    useRepoCommitAfter: vi.fn(),
  };
});
vi.mock('@/data/repo', async (actual) => ({
  ...(await actual<object>()),
  useRepoLog: reads.useRepoLog,
  useRepoCommitDiff: reads.useRepoCommitDiff,
  useRepoCommitAfter: reads.useRepoCommitAfter,
}));
import { ChangesScreen } from '@/screens/changes/ChangesScreen';
import { CommitDetail } from '@/screens/changes/CommitDetail';
import { CommitHistory } from '@/screens/changes/CommitHistory';
import { HunkLines } from '@/components/HunkLines';
import { zh, zhf } from './i18n-setup.js';

const NOW = Date.UTC(2026, 10, 3, 12);
const commit = (sha: string, over: Partial<RepoCommit> = {}): RepoCommit => ({
  sha,
  parents: [],
  refs: [],
  author: 'Mei',
  author_email: 'mei@example.com',
  committed_at: NOW - 3_600_000,
  subject: `subject of ${sha}`,
  body: '',
  ...over,
});
const sha = (n: number) => n.toString(16).padStart(40, '0');

const sessions = [
  { id: 'refund-list', title: 'Refund front-end list', state: 'idle', waiting: 0 },
] as unknown as WorkbenchSession[];

beforeEach(() => {
  reads.log = () => reads.landed(null);
  reads.diff = reads.landed(null);
  reads.after = reads.landed(null);
  reads.useRepoLog.mockReset();
  reads.useRepoLog.mockImplementation((projectId, limit, skip, ref) =>
    projectId === null ? reads.landed(null) : reads.log(projectId, limit, skip, ref),
  );
  reads.useRepoCommitDiff.mockReset();
  reads.useRepoCommitDiff.mockImplementation(() => reads.diff);
  reads.useRepoCommitAfter.mockReset();
  reads.useRepoCommitAfter.mockImplementation(() => reads.after);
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

/** What a row's attribution draws; it has no hooks of its own. */
/** Calls the handlers from the innermost out, as a click bubbles, until one stops it. */
describe('commits tab', () => {
  it('sits before Pull requests in the tab bar and shows the commit graph', async () => {
    vi.stubGlobal('window', {
      addEventListener() {},
      removeEventListener() {},
      pantheon: { query: vi.fn(async () => ({ ok: true, value: { changes: [] } })) },
    });
    const host = mount(() => ChangesScreen({ projectId: 'alpha', sessions }));
    await host.flush();
    const tabs = nodes(host.value).filter((n) => n.type === Tabs.Tab);
    expect(tabs.slice(-2).map((n) => n.props.value)).toEqual(['commits', 'pulls']);
    expect(text(tabs.at(-2)!)).toBe(zh('changes.commits.tab'));
    expect(nodes(host.value).some((n) => n.type === CommitHistory)).toBe(false);
    find(host.value, (n) => n.type === Tabs.Root).props.onValueChange('commits');
    host.render();
    expect(find(host.value, (n) => n.type === Tabs.Root).props.value).toBe('commits');
    expect(find(host.value, (n) => n.type === CommitHistory).props).toMatchObject({
      projectId: 'alpha',
      sessions,
    });
  });
});

describe('commit detail', () => {
  const diff: LandingDiff = {
    source: '/repo',
    from_sha: sha(2),
    to_sha: sha(1),
    files: [
      { path: 'src/refunds.ts', status: 'modified', additions: 3, deletions: 1 },
      { path: 'src/list.ts', status: 'added', additions: 9, deletions: 0 },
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
  };
  const BODY = 'Why:\n  - the list paged twice\n    when sorted\n\nDone.';
  const shown = (onOpen = vi.fn()) =>
    mount(() =>
      CommitDetail({
        projectId: 'alpha',
        sha: sha(1),
        commit: commit(sha(1), { parents: [sha(2)], body: BODY, session_id: 'refund-list' }),
        sessions,
        onOpen,
        onClose() {},
      }),
    );

  it('lists the files of repo.commit_diff and shows the diff of the picked one', () => {
    reads.diff = reads.landed(diff);
    const host = shown();
    expect(reads.useRepoCommitDiff).toHaveBeenCalledWith('alpha', sha(1));
    const fileButtons = () =>
      nodes(host.value).filter((n) => n.type === 'button' && n.props.className === 'chg-dfl-h');
    expect(fileButtons().map((b) => b.props['aria-label'])).toEqual(
      diff.files.map((f) => zhf('changes.commits.showFile', { path: f.path })),
    );
    const hunks = () =>
      nodes(host.value)
        .filter((n) => n.type === HunkLines)
        .map((n) => n.props.hunk.id);
    expect(hunks()).toEqual(['H1']);
    fileButtons()[1]!.props.onClick();
    host.render();
    expect(hunks()).toEqual(['H2']);
    expect(fileButtons().map((b) => b.props['aria-current'])).toEqual([undefined, true]);
  });
});
