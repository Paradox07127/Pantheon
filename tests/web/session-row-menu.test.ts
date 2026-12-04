import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import type { PopupMenuItem, WorkbenchSession } from '@pantheon/protocol';
import { ContextMenu } from '../../apps/web/node_modules/@base-ui/react/context-menu/index.mjs';
import { PreviewCard } from '../../apps/web/node_modules/@base-ui/react/preview-card/index.mjs';
import { HookHost, find, named, nodes, text, mount, unmountAll } from './web-hook-host.js';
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
  }),
}));
import { SessionListRow } from '@/screens/sessions/SessionsScreen';
import { zh } from './i18n-setup.js';

type Listener = (e: KeyboardEvent) => void;

const listed = (
  state: WorkbenchSession['state'],
  extra: Partial<WorkbenchSession> = {},
): WorkbenchSession => ({
  id: 'session-a',
  created_at: '2026-11-03T00:00:00.000Z',
  title: 'Release notes',
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: 'workspace-a',
  workspace_kind: 'linked_worktree',
  state,
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-11-03T00:00:00.000Z',
  changes: null,
  merge: null,
  ...extra,
});
const workspace = { id: 'workspace-a', path: '/work/a', base_sha: 'abc1234' };

let listeners: Listener[] = [];
let sent: { type: string; input: unknown }[];
let openWindow: ReturnType<typeof vi.fn>;
let popupMenu: ReturnType<typeof vi.fn<(entries: PopupMenuItem[]) => Promise<string | null>>>;

const stubWindow = (bridge: boolean) =>
  vi.stubGlobal('window', {
    ...(bridge
      ? {
          pantheon: {
            command: vi.fn(async (command: any) => {
              sent.push(command);
              return { ok: true, value: {} };
            }),
            query: vi.fn(async () => ({ ok: false, error: { code: 'x', message: 'x' } })),
            openWindow,
            popupMenu,
          },
        }
      : {}),
    addEventListener: (type: string, fn: Listener) => type === 'keydown' && listeners.push(fn),
    removeEventListener: (type: string, fn: Listener) => {
      if (type === 'keydown') listeners = listeners.filter((l) => l !== fn);
    },
  });

// The clickable entries, plain items or ones turned off with a reason.
const items = (tree: unknown): ReactElement<any>[] =>
  nodes(tree as any).filter(
    (n) =>
      typeof n.type !== 'string' &&
      (typeof n.props.onClick === 'function' || n.props.disabled === true) &&
      n.props['aria-label'] === undefined,
  );
// An entry's label is its text, or the text of its label span when a hint follows it.
const labelOf = (n: ReactElement<any>) =>
  text(nodes(n.props.children).find((c) => c.props.className === 'mn-tx') ?? n);
const row = (s: WorkbenchSession, onSelect = () => {}) =>
  mount(() => SessionListRow({ session: s, on: false, now: 0, onSelect }));
const popupOf = (h: HookHost<any>) =>
  find(h.value, (n) => n.props.className === 'mn mn-menu pop' && n.props.style !== undefined);

beforeEach(() => {
  sent = [];
  listeners = [];
  openWindow = vi.fn(async () => ({ ok: true, value: null }));
  popupMenu = vi.fn(async () => null);
  mock.board = {
    board: {
      sessions: [{ id: 'session-a', revision: 5, project_id: 'project-a' }],
      session_turns: [],
      projects: [],
      workspaces: [workspace],
      cursor: 1,
    },
    events: [],
    status: { state: 'live' },
    resync: 0,
    refresh() {},
  };
  mock.shell = {
    sessionId: 'session-b',
    followFirstSession: vi.fn(),
    openSession: vi.fn(),
  };
  stubWindow(true);
  vi.stubGlobal('navigator', { userAgent: 'Macintosh', clipboard: { writeText: vi.fn() } });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('session row native menu', () => {
  // The items a native menu shows, its submenus' items in place of the submenus.
  const leaves = (entries: PopupMenuItem[]): PopupMenuItem[] =>
    entries.flatMap((entry) =>
      'separator' in entry ? [] : entry.items ? leaves(entry.items) : [entry],
    );
  const rightClick = (h: HookHost<any>) => {
    const row = named(h.value, 'SessionRowButton');
    const button = (row.type as (props: unknown) => ReactElement<any>)(row.props);
    const e = { preventDefault: vi.fn() };
    button.props.onContextMenu?.(e);
    return { name: button.props['aria-label'] as string, e };
  };
  const hasContextMenu = (h: HookHost<any>) =>
    nodes(h.value).some((n) => n.type === ContextMenu.Root);

  it('pops up the items of the ⋯ menu as a native menu on right-click and runs the one picked', async () => {
    popupMenu.mockImplementation(
      async (entries) =>
        (
          leaves(entries).find(
            (entry) => 'label' in entry && entry.label === zh('sessions.rowMenu.open'),
          ) as { id: string }
        ).id,
    );
    const h = row(listed('ready'));
    const shown = items(popupOf(h)).map(labelOf);
    expect(hasContextMenu(h)).toBe(false);
    const { name, e } = rightClick(h);
    expect(name.startsWith('Release notes')).toBe(true);
    expect(e.preventDefault).toHaveBeenCalled();
    await h.flush();
    expect(popupMenu).toHaveBeenCalledTimes(1);
    const native = leaves(popupMenu.mock.calls[0]![0]);
    expect(native.map((entry) => 'label' in entry && entry.label)).toEqual(shown);
    expect(native.map((entry) => 'enabled' in entry && entry.enabled)).toEqual(
      items(popupOf(h)).map((n) => n.props.disabled !== true),
    );
    expect(mock.shell.openSession).toHaveBeenCalledWith('session-a');
  });
});

describe('session row preview card', () => {
  const preview = (on: boolean) => {
    const h = mount(() =>
      SessionListRow({ session: listed('idle'), on, now: 0, onSelect: () => {} }),
    );
    const root = () => find(h.value, (n) => n.type === PreviewCard.Root);
    root().props.onOpenChange(true);
    h.render();
    return { h, root };
  };

  it('shows the preview card when the pointer rests on another row', () => {
    const { h, root } = preview(false);
    expect(root().props.open).toBe(true);
    expect(named(h.value, 'SessionPreview').props.session.title).toBe('Release notes');
  });

  it('keeps the preview card closed on the selected row', () => {
    const { h, root } = preview(true);
    expect(root().props.open).toBe(false);
    expect(named(h.value, 'SessionRowButton').props.on).toBe(true);
  });
});
