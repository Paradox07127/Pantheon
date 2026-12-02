import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { find, HookHost, mount as host, named, nodes, text, unmountAll } from './web-hook-host.js';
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
import { Menu } from '../../apps/web/node_modules/@base-ui/react/menu/index.mjs';
import { NewSession } from '@/screens/sessions/SessionsScreen';
import { useDrafts } from '@/data/drafts';
import { t } from '@/i18n';
import { zh } from './i18n-setup.js';

const HOUR = 3_600_000;
const branch = (name: string, sha: string, hoursAgo: number, checked_out = false) => ({
  name,
  sha,
  commit_time: Date.now() - hoursAgo * HOUR,
  checked_out,
});

let command: ReturnType<typeof vi.fn>;
let query: ReturnType<typeof vi.fn>;
let branches: () => Promise<unknown>;
const start = zh('sessions.newWorkspace.start');
const from = (name: string) =>
  t({ id: 'sessions.newWorkspace.from', defaultMessage: 'From {name}' }, { name });

async function mount(projectId = 'project-a') {
  const h = host(() =>
    NewSession({
      projectId,
      defaults: undefined,
      focus: 0,
      onCreated: () => {},
      recent: [],
      onOpen: () => {},
      onClose: () => {},
    }),
  );
  await h.flush();
  // The start point belongs to a worktree, which the user picks over the project folder.
  find(
    h.value,
    (n) => n.props['aria-label'] === zh('sessions.newWorkspace.where'),
  ).props.onValueChange('worktree');
  h.render();
  return h;
}
const labelled = (label: string) => (n: ReactElement<any>) => n.props['aria-label'] === label;
const classed = (name: string) => (n: ReactElement<any>) =>
  String(n.props.className ?? '')
    .split(' ')
    .includes(name);
const startMenu = (h: HookHost<any>) =>
  find(h.value, (n) => n.type === Menu.Root && nodes(n.props.children).some(labelled(start)));
async function open(h: HookHost<any>) {
  startMenu(h).props.onOpenChange(true, {});
  await h.flush();
}
const rows = (h: HookHost<any>) => nodes(startMenu(h)).filter(classed('cr-bri'));
const trigger = (h: HookHost<any>) => text(find(h.value, labelled(start)));
function choose(h: HookHost<any>, name: string) {
  const row = rows(h).find((n) => text(find(n, classed('cr-brn'))) === name)!;
  find(startMenu(h), (n) => typeof n.props.onValueChange === 'function').props.onValueChange(
    row.props.value,
  );
  h.render();
}
async function send(h: HookHost<any>) {
  find(h.value, labelled(zh('sessions.composer.firstMessage'))).props.onChange({
    target: { value: 'check the signature' },
  });
  h.render();
  named(h.value, 'SendButton').props.onPress();
  await h.flush();
  return (command.mock.calls.at(-1) as any)[0].input;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  useDrafts.setState({ drafts: {}, answers: {} });
  mock.board = {
    board: {
      cursor: 1,
      projects: [
        { id: 'project-a', name: 'Pantheon', roots: ['/work/pantheon'] },
        { id: 'project-b', name: 'Payments', roots: ['/work/payments'] },
      ],
    },
    events: [],
    status: { state: 'live' },
    resync: 0,
    refresh() {},
  };
  command = vi.fn(async () => ({ ok: true, value: { id: 'session-new' } }));
  branches = async () => ({
    ok: true,
    value: [
      branch('fix/rounding', '1111111aaaaaaa', 1.5),
      branch('main', 'abcdef1234567', 3.5, true),
      branch('old/report', '2222222bbbbbbb', 50),
    ],
  });
  query = vi.fn(async (method: string) =>
    method === 'project.head'
      ? {
          ok: true,
          value: { branch: 'main', sha: 'abcdef1234567', subject: 'Fix', uncommitted: 0 },
        }
      : method === 'project.branches'
        ? branches()
        : { ok: false, error: { code: 'unknown_route', message: method } },
  );
  vi.stubGlobal('window', {
    pantheon: { query, command },
    addEventListener() {},
    removeEventListener() {},
  });
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('starts the session from the picked branch and names it on the trigger and the chip', async () => {
  const h = await mount();
  await open(h);
  choose(h, 'fix/rounding');
  expect(trigger(h)).toBe(from('fix/rounding'));
  expect(text(find(h.value, labelled(zh('sessions.composer.whereStarts'))))).toContain(
    'fix/rounding',
  );
  const input = await send(h);
  expect(input.from).toEqual({ branch: 'fix/rounding' });
});
