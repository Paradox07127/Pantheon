import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { ProjectSummary } from '@pantheon/protocol';
import { find, mount as host, nodes, text, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({
  board: {} as any,
  shell: {} as any,
  summaries: [] as ProjectSummary[] | null,
}));
const store = vi.hoisted(
  () => (state: () => any) =>
    Object.assign((selector?: any) => (selector ? selector(state()) : state()), {
      getState: state,
      setState: (patch: object) => Object.assign(state(), patch),
    }),
);
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({ useShell: store(() => mock.shell) }));
vi.mock('@/data/projects-summary', async (actual) => ({
  ...(await actual<object>()),
  useProjectsSummary: () => ({
    data: mock.summaries,
    loading: mock.summaries === null,
    error: null,
    reload() {},
  }),
}));
import { Sidebar } from '@/components/Sidebar';
import { zh } from './i18n-setup.js';

const summary = (project_id: string, needs_you: number, running: number): ProjectSummary => ({
  project_id,
  name: project_id,
  counts: { running, waiting: 0, ready: 0, failed: 0 },
  merged_today: 0,
  needs_you,
  last_activity_at: null,
});

const PROJECTS = [
  { id: 'alpha', name: 'Alpha', roots: [] },
  { id: 'beta', name: 'Beta', roots: [] },
  { id: 'gamma', name: 'Gamma', roots: [] },
];

const screen = (id: string) => zh(`app.screenName.${id}`);
beforeEach(() => {
  mock.board = { board: null, events: [], status: { state: 'live' } };
  mock.shell = { screen: 'projects', sessionId: null, sessionGroup: null };
  mock.summaries = [summary('alpha', 0, 2), summary('beta', 3, 1), summary('gamma', 0, 0)];
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('navigator', { userAgent: 'Macintosh' });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

function mount(
  options: { collapsed?: boolean; choose?: (id: string) => void; current?: string } = {},
) {
  return host(() =>
    Sidebar({
      layout: {
        collapsed: options.collapsed ?? false,
        width: 248,
        resize: () => {},
        commit: () => {},
        reset: () => {},
        toggle: () => {},
      },
      projects: PROJECTS,
      currentProjectId: options.current ?? 'alpha',
      onChooseProject: options.choose ?? (() => {}),
      list: { data: [], loading: false, error: null, reload() {} } as any,
      allNeeds: { items: [], error: null } as any,
    }),
  );
}

const isFn = (n: ReactElement<any>, name: string) =>
  typeof n.type === 'function' && n.type.name === name;

/** Renders a function component found in the tree, one level down. */
function expand(node: ReactElement<any>) {
  return host(() => (node.type as (props: object) => any)(node.props)).value;
}

/** The open sidebar with its project list rendered in place. */
function openSidebar(choose?: (id: string) => void, current?: string) {
  const tree = mount({ choose, current }).value;
  const list = nodes(tree).find((n) => isFn(n, 'ProjectList'));
  return { tree, list: list ? expand(list) : null };
}

const projectRows = (list: ReactNode) =>
  nodes(list).filter((n) => n.type === 'button' && /\bsb-pr\b/.test(n.props.className ?? ''));

describe('sidebar on the all projects screen', () => {
  it('heads the sidebar with all projects as the current page and lists the projects', () => {
    const { tree, list } = openSidebar();
    const top = find(tree, (n) => isFn(n, 'ProjectMenu'));
    expect(top.props.current).toBe('page');
    expect(text(top.props.children)).toBe(screen('projects'));
    expect(
      nodes(list).some(
        (n) => n.props.className === 'sb-sh' && text(n) === zh('components.sidebar.projects'),
      ),
    ).toBe(true);
    expect(
      projectRows(list).map((row) => text(nodes(row).find((n) => n.props.className === 'sb-pn'))),
    ).toEqual(['Beta', 'Alpha', 'Gamma']);
  });
  it('opens the project of a clicked row', () => {
    const chosen: string[] = [];
    const { list } = openSidebar((id) => chosen.push(id));
    projectRows(list)
      .find((row) => text(row.props.children).startsWith('Gamma'))!
      .props.onClick();
    expect(chosen).toEqual(['gamma']);
  });
});
