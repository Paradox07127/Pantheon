import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import type { WorkbenchSession } from '@pantheon/protocol';
import { zh } from './i18n-setup.js';
import {
  find,
  HookHost,
  mount as mountHook,
  named,
  nodes,
  text,
  unmountAll,
} from './web-hook-host.js';
const mock = vi.hoisted(() => ({ board: {} as any }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
import { NewSession } from '@/screens/sessions/SessionsScreen';
import { useDrafts } from '@/data/drafts';

const running = {
  id: 'session-r',
  created_at: '2026-01-01T00:00:00.000Z',
  title: 'Signature check',
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: 'workspace-r',
  workspace_kind: 'linked_worktree',
  state: 'running',
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-01-01T00:00:00.000Z',
  changes: { files: 2, additions: 61, deletions: 19 },
  merge: null,
} as const;

let command: ReturnType<typeof vi.fn>;
let query: ReturnType<typeof vi.fn>;
let head: Record<string, unknown>;
let keydown: ((e: unknown) => void) | null;
let opened: string[];
const held = zh('sessions.newWorkspace.folderHeld').replace('{title}', 'Signature check');

async function mount(recent: readonly WorkbenchSession[] = [running]) {
  const h = mountHook(() =>
    NewSession({
      projectId: 'project-a',
      defaults: undefined,
      focus: 0,
      onCreated: () => {},
      recent: [...recent],
      onOpen: (id: string) => opened.push(id),
      onClose: () => {},
    }),
  );
  await h.flush();
  return h;
}
const labelled = (label: string) => (n: ReactElement<any>) => n.props['aria-label'] === label;
const chip = (h: HookHost<any>) =>
  text(find(h.value, labelled(zh('sessions.composer.whereStarts'))));
function type(h: HookHost<any>, input: string) {
  find(h.value, labelled(zh('sessions.composer.firstMessage'))).props.onChange({
    target: { value: input },
  });
  h.render();
}
async function send(h: HookHost<any>) {
  type(h, 'check the signature');
  named(h.value, 'SendButton').props.onPress();
  await h.flush();
  expect(command).toHaveBeenCalledTimes(1);
  return (command.mock.calls[0] as any)[0].input;
}
function refer(h: HookHost<any>, at = 0) {
  const group = find(h.value, labelled(zh('sessions.composer.inProgress')));
  nodes(group)
    .filter((n) => n.type === 'button' && text(n) === zh('sessions.newWorkspace.referSession'))
    [at]!.props.onClick();
  h.render();
}

beforeEach(() => {
  useDrafts.setState({ drafts: {}, answers: {} });
  mock.board = {
    board: {
      cursor: 1,
      projects: [{ id: 'project-a', name: 'Pantheon', roots: ['/work/pantheon'] }],
    },
    events: [],
    status: { state: 'live' },
    resync: 0,
    refresh() {},
  };
  command = vi.fn(async () => ({ ok: true, value: { id: 'session-new' } }));
  head = {
    branch: 'main',
    sha: 'abcdef1234567',
    subject: 'Fix the board',
    committed_at: 1,
    uncommitted: 0,
  };
  keydown = null;
  opened = [];
  query = vi.fn(async (method: string) =>
    method === 'project.head'
      ? { ok: true, value: head }
      : { ok: false, error: { code: 'unknown_route', message: method } },
  );
  vi.stubGlobal('window', {
    pantheon: { query, command },
    addEventListener(type: string, listener: (e: unknown) => void) {
      if (type === 'keydown') keydown ??= listener;
    },
    removeEventListener() {},
  });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

it('refers a session from its suggestion, starts from it and sends it along', async () => {
  const h = await mount();
  type(h, '');
  refer(h);
  const card = find(h.value, labelled('Signature check'));
  expect(text(card)).toContain('Signature check');
  expect(text(card)).toContain('+61');
  expect(text(card)).toContain('−19');
  expect(text(find(h.value, labelled(zh('sessions.newWorkspace.start'))))).toBe(
    '从 Signature check',
  );
  expect(chip(h)).toContain('Signature check');
  const input = await send(h);
  expect(input.refs).toEqual([{ kind: 'session', id: 'session-r' }]);
  expect(input.from).toEqual({ session_id: 'session-r' });
});

it('starts in the current folder without a choice and lets the daemon pick the workspace', async () => {
  const h = await mount();
  expect(chip(h)).toBe('Pantheon当前目录main');
  expect(nodes(h.value).some((n) => text(n) === held)).toBe(false);
  expect((await send(h)).workspace).toBe('auto');
});
