import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { Session, NeedsYouItem } from '@pantheon/domain';
import type { WorkbenchSession } from '@pantheon/protocol';
import { find, named, text, mount, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({ board: {} as any }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({
  useShell: (selector: any) => selector({ openSettings() {} }),
}));
vi.mock('@/data/feedback', async (actual) => ({
  ...(await actual<object>()),
  useFeedback: (selector: any) => selector({ items: {} }),
}));
import { ResolveButtons } from '@/screens/sessions/parts';
import { SessionHeader } from '@/screens/sessions/SessionsScreen';
import { zh } from './i18n-setup.js';

const button = (tree: any, label: string) =>
  find(tree, (n) => n.type === 'button' && text(n) === label);

let commands: { type: string; input: unknown; expected_revision: number | null }[];

beforeEach(() => {
  commands = [];
  mock.board = {
    board: { sessions: [], session_turns: [], projects: [], workspaces: [], cursor: 1 },
    events: [],
    status: { state: 'live' },
    cursor: 1,
    resync: 0,
    refresh() {},
  };
  vi.stubGlobal('window', {
    pantheon: {
      query: vi.fn(async () => ({ ok: true, value: undefined })),
      command: vi.fn(async (command: any) => {
        commands.push(command);
        return { ok: true, value: {} };
      }),
    },
    addEventListener() {},
    removeEventListener() {},
  });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

it('discards a reconciling session only after the confirmation, at the revision of its needs-you item', async () => {
  const item: NeedsYouItem = {
    source: { table: 'sessions', id: 'session-a', revision: 4 },
    kind: 'session.reconciling',
    project_id: 'project-a',
    status: 'reconciling',
    created_at: 1,
    reason: 'reconciliation_required',
    decision: 'other',
    actions: [
      { command: 'session.resolve', allowed: false, disabled_reason: 'termination_unconfirmed' },
      { command: 'session.discard', allowed: true },
    ],
  };
  const h = mount(() => ResolveButtons({ item, title: 'Release notes' }));
  expect(named(h.value, 'DiscardDialog').props.open).toBe(false);
  button(h.value, zh('sessions.parts.discardChanges')).props.onClick();
  await h.flush();
  expect(commands).toEqual([]);
  const dialog = named(h.value, 'DiscardDialog');
  expect(dialog.props).toMatchObject({ open: true, title: 'Release notes' });
  const confirm = mount(() => (dialog.type as (props: unknown) => ReactNode)(dialog.props));
  button(confirm.value, zh('sessions.parts.discard')).props.onClick();
  await confirm.flush();
  await h.flush();
  expect(commands).toMatchObject([
    { type: 'session.discard', input: { session_id: 'session-a' }, expected_revision: 4 },
  ]);
  expect(named(h.value, 'DiscardDialog').props.open).toBe(false);
});

const worktreeSession: Session = {
  id: 'session-a',
  revision: 3,
  project_id: 'project-a',
  runtime: 'claude',
  state: 'open',
  turn_count: 1,
  workspace_id: 'workspace-a',
};
const worktreeListed: WorkbenchSession = {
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

it('confirms discard of a live worktree session and leaves its thread', async () => {
  const onDiscarded = vi.fn();
  const h = mount(() =>
    SessionHeader({
      session: worktreeSession,
      listed: worktreeListed,
      title: 'Release notes',
      panels: [],
      onPanel() {},
      overview: true,
      onDiscarded,
    }),
  );
  const more = named(h.value, 'MoreMenu');
  const menu = mount(() => (more.type as (props: unknown) => ReactNode)(more.props));
  find(
    menu.value,
    (n) =>
      typeof n.type !== 'string' &&
      typeof n.props.onClick === 'function' &&
      text(n) === zh('sessions.model.menu.discard'),
  ).props.onClick();
  await menu.flush();
  await h.flush();
  const dialog = named(h.value, 'DiscardDialog');
  const confirm = mount(() => (dialog.type as (props: unknown) => ReactNode)(dialog.props));
  button(confirm.value, zh('sessions.parts.discard')).props.onClick();
  await confirm.flush();
  await h.flush();
  expect(commands).toMatchObject([
    { type: 'session.discard', input: { session_id: 'session-a' }, expected_revision: 3 },
  ]);
  expect(onDiscarded).toHaveBeenCalledOnce();
});
