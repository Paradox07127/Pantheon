import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { NeedsYouItem } from '@pantheon/domain';
import type { WorkbenchSession } from '@pantheon/protocol';
import { Sidebar } from '@/components/Sidebar';
import type { useBoard } from '@/data/board';
import type { NeedsYouState } from '@/data/needs-you';
import { zh } from './i18n-setup.js';

const screen = (key: string) => zh(`app.screenName.${key}`);
const side = (key: string) => zh(`components.sidebar.${key}`);

// Server rendering reads a store's initial state, so the connection state comes from here.
const connection = vi.hoisted(() => ({
  status: { state: 'connecting' } as ReturnType<(typeof useBoard)['getState']>['status'],
}));
vi.mock('@/data/board', async (actual) => {
  const real = await actual<typeof import('@/data/board')>();
  return {
    ...real,
    useBoard: Object.assign(
      (selector: (state: unknown) => unknown) =>
        selector({ ...real.useBoard.getState(), status: connection.status }),
      real.useBoard,
    ),
  };
});
// With no stored project the shell starts on all projects; these render a project page.
vi.mock('@/store', async (actual) => {
  const real = await actual<typeof import('@/store')>();
  return {
    ...real,
    useShell: Object.assign(
      (selector: (state: unknown) => unknown) =>
        selector({ ...real.useShell.getState(), screen: 'flow' }),
      real.useShell,
    ),
  };
});

const session = (id: string, state: WorkbenchSession['state']): WorkbenchSession => ({
  id,
  created_at: '2026-01-01T00:00:00.000Z',
  title: `title of ${id}`,
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: `workspace-${id}`,
  workspace_kind: 'linked_worktree',
  state,
  waiting: state === 'waiting' ? 1 : 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-01-01T00:00:00.000Z',
  changes: null,
  merge: null,
});

const needsOf = (items: NeedsYouItem[]): NeedsYouState => ({
  items,
  loading: false,
  error: null,
  reload() {},
});

beforeAll(() => vi.stubGlobal('navigator', { userAgent: 'Macintosh' }));
afterAll(() => vi.unstubAllGlobals());

const PROJECTS = [
  { id: 'project-a', name: 'Alpha', roots: [] },
  { id: 'project-b', name: 'Beta', roots: [] },
];

const render = (
  options: {
    current?: string | null;
    sessions?: WorkbenchSession[];
    collapsed?: boolean;
    all?: NeedsYouItem[];
  } = {},
) =>
  renderToStaticMarkup(
    createElement(Sidebar, {
      layout: {
        collapsed: options.collapsed ?? false,
        width: 280,
        resize() {},
        commit() {},
        reset() {},
        toggle() {},
      },
      projects: PROJECTS,
      currentProjectId: options.current === undefined ? 'project-a' : options.current,
      onChooseProject() {},
      list: {
        data: options.sessions ?? [],
        loading: false,
        error: null,
        reload() {},
      },
      allNeeds: needsOf(options.all ?? []),
    }),
  );

/** The markup inside the section labelled `label`, nested sections included. */
function section(html: string, label: string): string {
  const open = new RegExp(`<section[^>]*aria-label="${label}"[^>]*>`).exec(html);
  if (!open) throw new Error(`no section labelled ${label}`);
  const start = open.index + open[0].length;
  const tags = /<section\b|<\/section>/g;
  tags.lastIndex = start;
  let depth = 1;
  for (let tag = tags.exec(html); tag; tag = tags.exec(html)) {
    depth += tag[0] === '</section>' ? -1 : 1;
    if (depth === 0) return html.slice(start, tag.index);
  }
  throw new Error(`section ${label} is not closed`);
}

describe('sidebar zones', () => {
  it('keeps the session list inside the current project, with the trace and memory entries', () => {
    const html = render({ sessions: [session('a', 'running')] });
    const project = section(html, side('currentProject'));
    for (const entry of ['trace', 'memory'].map(screen)) expect(project).toContain(entry);
    expect(project).toContain(`<nav class="ss-list" aria-label="${screen('sessions')}"`);
    expect(project).toContain('title of a');
    expect(project).not.toContain(screen('settings'));
    expect(html).toContain(screen('settings'));
  });

  it('shows a labelled icon rail when folded', () => {
    const html = render({ collapsed: true });
    expect(html).toContain(`<aside class="sb sb-rail" aria-label="${side('navigation')}"`);
    for (const label of [
      side('newSession'),
      screen('projects'),
      screen('settings'),
      side('connectionConnecting'),
    ])
      expect(html).toContain(`aria-label="${label}"`);
    for (const label of ['trace', 'memory'].map(screen))
      expect(html).toContain(`aria-label="${label}"`);
    expect(html).not.toContain(side('switchProject'));
  });
});

describe('sidebar bottom and title row', () => {
  afterEach(() => {
    connection.status = { state: 'connecting' };
  });

  it('shows the connection only while it is not live', () => {
    for (const collapsed of [false, true]) {
      connection.status = { state: 'live' };
      expect(render({ collapsed })).not.toContain('sb-conn');
      connection.status = { state: 'offline', reason: 'gone' };
      expect(render({ collapsed })).toContain('class="sb-conn"');
    }
  });
});
