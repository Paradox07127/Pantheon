import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NeedsYouItem } from '@pantheon/domain';
import type { ProjectSummary } from '@pantheon/protocol';
import { find, mount, named, nodes, text, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({
  board: {} as any,
  shell: {} as any,
  current: {} as any,
}));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({ useShell: { getState: () => mock.shell } }));
vi.mock('@/data/current-project', () => ({
  useCurrentProject: Object.assign((selector: any) => selector(mock.current), {
    getState: () => mock.current,
    subscribe: () => () => {},
  }),
}));
vi.mock('@/screens/projects/view', () => ({
  useProjectsView: () => ({ query: '', opening: false, setQuery() {}, setOpening() {} }),
}));
import { forgetQuery } from '@/data/query-cache';
import { ProjectRow, ProjectsScreen, SummaryPanel } from '@/screens/projects/ProjectsScreen';
import { zh, zhf } from './i18n-setup.js';

const NOW = Date.parse('2026-11-03T12:00:00.000Z');
const MINUTE = 60_000;

const summary = (project_id: string, extra: Partial<ProjectSummary> = {}): ProjectSummary => ({
  project_id,
  name: `name of ${project_id}`,
  counts: { running: 0, waiting: 0, ready: 0, failed: 0 },
  merged_today: 0,
  needs_you: 0,
  last_activity_at: null,
  ...extra,
});

const project = (id: string) => ({
  id,
  revision: 1,
  name: `name of ${id}`,
  roots: [`/work/${id}`],
});

const row = (s: ProjectSummary | undefined, needs: NeedsYouItem[] = []) =>
  ProjectRow({
    project: project(s?.project_id ?? 'p') as any,
    summary: s,
    needs,
    now: NOW,
    onOpenSettings: () => {},
    onRemove: () => {},
  });

const byLabel = (tree: any, label: string) => find(tree, (n) => n.props['aria-label'] === label);
const opener = (tree: any) =>
  find(tree, (n) => n.type === 'button' && text(n) === 'name of project-b');

beforeEach(() => {
  mock.shell = {
    setScreen: vi.fn(),
    openSessionGroup: vi.fn(),
    followFirstSession: vi.fn(),
  };
  mock.current = { projectId: 'project-a', choose: vi.fn() };
});

describe('project table row', () => {
  const full = summary('project-b', {
    counts: { running: 2, waiting: 1, ready: 0, failed: 3 },
    needs_you: 4,
    last_activity_at: '2026-11-03T11:00:00.000Z',
  });

  it('opens the project sessions from the row', () => {
    opener(row(full)).props.onClick();
    expect(mock.current.choose).toHaveBeenCalledWith('project-b');
    expect(mock.shell.setScreen).toHaveBeenCalledWith('sessions');
  });

  const asking = summary('project-b', {
    needs_you: 5,
    waiting: {
      by_decision: { question: 1, budget: 3, permission: 1 },
      longest_wait_ms: 25 * MINUTE,
    },
  });

  it('counts the decisions waiting and opens the project inbox from the count', () => {
    const count = find(
      row(asking),
      (n) => n.type === 'button' && text(n) === zhf('projects.row.decisionsWaiting', { count: 5 }),
    );
    count.props.onClick();
    expect(mock.current.choose).toHaveBeenCalledWith('project-b');
    expect(mock.shell.openSessionGroup).toHaveBeenCalledWith('inbox');
  });
});

describe('summary panel', () => {
  const asks = [{ project_id: 'a', created_at: NOW }] as NeedsYouItem[];
  const shown = (tree: any) => [
    ...nodes(tree)
      .filter((n) => n.props.trigger)
      .map((n) => n.props.trigger),
    find(tree, (n) => n.type === 'div' && n !== tree),
  ];

  it('adds up needs-you across projects, running, ready and merged today', () => {
    const tree = SummaryPanel({
      summaries: [
        summary('a', {
          needs_you: 3,
          counts: { running: 2, waiting: 0, ready: 1, failed: 0 },
          merged_today: 4,
        }),
        summary('b', {
          needs_you: 1,
          counts: { running: 1, waiting: 1, ready: 0, failed: 2 },
          merged_today: 5,
        }),
        summary('c', { counts: { running: 0, waiting: 0, ready: 2, failed: 0 } }),
      ],
      needs: asks,
    });
    const labels = ['needsYou', 'running', 'ready', 'mergedToday'].map((k) =>
      zh(`projects.summary.${k}`),
    );
    expect(shown(tree).map(text)).toEqual(
      ['4跨 2 个项目', '3', '3', '9'].map((value, i) => labels[i] + value),
    );
    expect(shown(tree).map((c) => c.type)).toEqual(['button', 'button', 'button', 'div']);
  });
});

describe('projects screen', () => {
  beforeEach(() => {
    forgetQuery('import.candidates', 'all');
    mock.board = {
      board: { cursor: 1, projects: [project('alpha'), project('beta')], project_briefs: [] },
      events: [],
      status: { state: 'live' },
      resync: 0,
    };
    vi.stubGlobal('window', {
      addEventListener() {},
      removeEventListener() {},
      pantheon: {
        query: vi.fn(async (method: string) =>
          method === 'import.candidates'
            ? { ok: true, value: { indexing: null, candidates: [] } }
            : method === 'needs_you.list'
              ? {
                  ok: true,
                  value: {
                    items: [
                      { project_id: 'alpha', created_at: NOW - 5 * MINUTE },
                      { project_id: 'alpha', created_at: NOW - 30 * MINUTE },
                      { project_id: 'gone', created_at: NOW - 90 * MINUTE },
                    ],
                  },
                }
              : {
                  ok: true,
                  value: {
                    projects: [
                      summary('alpha', { needs_you: 2 }),
                      summary('gone', { needs_you: 9 }),
                    ],
                  },
                },
        ),
      },
    });
  });
  afterEach(() => {
    unmountAll();
    vi.unstubAllGlobals();
  });

  it('groups the project regions under all projects, each with its own needs-you items', async () => {
    const h = mount(() => ProjectsScreen({ onOpenSettings() {}, onOpenProject() {} }));
    await h.flush();
    const table = byLabel(h.value, zh('projects.title'));
    expect(table.props.role).toBe('group');
    const rows = nodes(table).filter(
      (n) => typeof n.type === 'function' && n.type.name === 'ProjectRow',
    );
    expect(rows.map((r) => [r.props.project.id, r.props.needs.length])).toEqual([
      ['alpha', 2],
      ['beta', 0],
    ]);
    expect(
      named(h.value, 'SummaryPanel').props.summaries.map((s: ProjectSummary) => s.project_id),
    ).toEqual(['alpha']);
  });
});
