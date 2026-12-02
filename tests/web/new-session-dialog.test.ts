import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { zh } from './i18n-setup.js';
import { find, HookHost, mount as mountHook, nodes, text, unmountAll } from './web-hook-host.js';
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

const session = (n: number) =>
  ({
    id: `session-${n}`,
    created_at: '2026-01-01T00:00:00.000Z',
    title: `Work ${n}`,
    runtime: 'claude',
    model: null,
    effort: null,
    permission_mode: 'ask',
    workspace_id: `workspace-${n}`,
    workspace_kind: 'linked_worktree',
    state: 'running',
    waiting: 0,
    reconciling: false,
    stopping: false,
    last_activity_at: '2026-01-01T00:00:00.000Z',
    changes: null,
    merge: null,
  }) as const;

let command: ReturnType<typeof vi.fn>;
let statuses: unknown[] | null = null;
let factsEmpty: boolean | null = null;
async function mount(extra: Record<string, unknown> = {}) {
  const onOpen = vi.fn();
  const onClose = vi.fn();
  const h = mountHook(() =>
    NewSession({
      projectId: 'project-a',
      defaults: undefined,
      focus: 0,
      onCreated: () => {},
      recent: [session(1)],
      onOpen,
      onClose,
      ...extra,
    }),
  );
  await h.flush();
  return { h, onOpen, onClose };
}
const labelled = (label: string) => (n: ReactElement<any>) => n.props['aria-label'] === label;
const region = (h: HookHost<any>) => find(h.value, labelled(zh('sessions.composer.newSession')));
function type(h: HookHost<any>, input: string) {
  find(h.value, labelled(zh('sessions.composer.firstMessage'))).props.onChange({
    target: { value: input },
  });
  h.render();
}
const press = (h: HookHost<any>, key: string) => {
  const event = {
    key,
    code: /^\d$/.test(key) ? `Digit${key}` : key,
    metaKey: true,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    nativeEvent: { isComposing: false },
    isDefaultPrevented: () => false,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  };
  region(h).props.onKeyDown(event);
  return event;
};

beforeEach(() => {
  useDrafts.setState({ drafts: {}, answers: {} });
  mock.board = {
    board: { cursor: 1, projects: [{ id: 'project-a', name: 'Pantheon' }] },
    events: [],
    status: { state: 'live' },
    resync: 0,
    refresh() {},
  };
  command = vi.fn(async () => ({ ok: true, value: { id: 'session-new' } }));
  statuses = null;
  factsEmpty = null;
  vi.stubGlobal('navigator', { userAgent: 'Macintosh' });
  vi.stubGlobal('window', {
    pantheon: {
      query: vi.fn(async (method: string) =>
        method === 'project.head'
          ? {
              ok: true,
              value: { branch: 'main', sha: 'abcdef1234567', subject: 'Fix', uncommitted: 0 },
            }
          : method === 'runtime.status' && statuses
            ? { ok: true, value: statuses }
            : method === 'project.facts.read' && factsEmpty !== null
              ? {
                  ok: true,
                  value: { facts: null, collected_at: null, workstreams: [], empty: factsEmpty },
                }
              : { ok: false, error: { code: 'unknown_route', message: method } },
      ),
      command,
    },
    addEventListener() {},
    removeEventListener() {},
  });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

it('sits in the page as a section named for the new session, and starts from its keys', async () => {
  const { h } = await mount();
  expect(region(h).type).toBe('section');
  type(h, 'fix the board');
  region(h).props.onKeyDown({
    key: 'Enter',
    code: 'Enter',
    metaKey: true,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    nativeEvent: { isComposing: false },
    isDefaultPrevented: () => false,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  });
  await h.flush();
  expect((command.mock.calls[0] as any)[0]).toMatchObject({
    type: 'session.create',
    input: { input: 'fix the board' },
  });
});

const fromScratch = (h: HookHost<any>) =>
  nodes(h.value).find(
    (n) => n.type === 'button' && text(n) === zh('sessions.composer.fromScratch'),
  ) as ReactElement<any> | undefined;

it('offers a start from scratch above the message box of an empty project', async () => {
  factsEmpty = true;
  const { h } = await mount();
  const start = fromScratch(h);
  expect(start).toBeDefined();
  const all = nodes(h.value);
  expect(all.indexOf(start!)).toBeLessThan(
    all.indexOf(find(h.value, labelled(zh('sessions.composer.firstMessage')))),
  );
  start!.props.onClick();
  await h.flush();
  expect(command).toHaveBeenCalledTimes(1);
  expect((command.mock.calls[0] as any)[0]).toMatchObject({
    type: 'session.create',
    input: { project_id: 'project-a', purpose: 'project_setup' },
  });
});

it('starts a main agent while its toggle is on, and keeps the toggle with the draft', async () => {
  const conductor = zh('sessions.conductor.name');
  const toggle = (h: HookHost<any>) => find(h.value, labelled(conductor));
  const first = await mount();
  expect(toggle(first.h).props['aria-pressed']).toBe(false);
  const tip = find(
    first.h.value,
    (n) =>
      typeof n.type === 'function' &&
      n.type.name === 'Tip' &&
      n.props.children?.props?.['aria-label'] === conductor,
  );
  expect(tip.props.content).toBe(conductor);
  toggle(first.h).props.onClick();
  first.h.render();
  unmountAll();

  const { h } = await mount();
  expect(toggle(h).props['aria-pressed']).toBe(true);
  type(h, 'plan the release');
  press(h, 'Enter');
  await h.flush();
  expect((command.mock.calls[0] as any)[0]).toMatchObject({
    type: 'session.create',
    input: { input: 'plan the release', purpose: 'conductor' },
  });
});
