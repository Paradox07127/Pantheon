import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Session } from '@pantheon/domain';
import { find, HookHost, nodes, text, mount as host, unmountAll } from './web-hook-host.js';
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
import { useDrafts } from '@/data/drafts';
import { usePrefill, useQueued, type QueuedMessage } from '@/screens/sessions/parts';
import { QueueDock } from '@/screens/sessions/QueueDock';
import { zh } from './i18n-setup.js';

const running: Session = {
  id: 'session-a',
  revision: 2,
  project_id: 'project-a',
  runtime: 'claude',
  state: 'running',
  turn_count: 1,
};
const attachment = { id: 'attachment-a', name: 'notes.txt', size: 12, mime: 'text/plain' };
const one: QueuedMessage = {
  text: 'first line\nsecond line',
  attachments: [attachment] as any,
  skills: [{ name: 'skill-a' }] as any,
};
const two: QueuedMessage = { text: 'two', attachments: [], skills: [] };

let session: Session;
let command: ReturnType<typeof vi.fn>;
const mount = () => host(() => QueueDock({ session }));
const rows = (h: HookHost<any>) => nodes(h.value).filter((n) => n.props.role === 'listitem');
const buttons = (h: HookHost<any>, label: string) =>
  nodes(h.value).filter((n) => n.type === 'button' && n.props['aria-label'] === label);

beforeEach(() => {
  session = running;
  useQueued.setState({ queued: { 'session-a': [one, two] }, failures: {} });
  usePrefill.setState({ prefill: {} });
  useDrafts.setState({ drafts: {}, answers: {} });
  mock.board = {
    status: { state: 'live' },
    board: { cursor: 1, projects: [] },
    events: [],
    resync: 0,
    refresh() {},
  };
  command = vi.fn(async () => ({ ok: true, value: {} }));
  vi.stubGlobal('window', {
    pantheon: { command, query: vi.fn(async () => ({ ok: true, value: [] })) },
    addEventListener() {},
    removeEventListener() {},
  });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

it('lists each queued message on one line, oldest first, under its own name', () => {
  const h = mount();
  expect(find(h.value, (n) => n.props.role === 'list').props['aria-label']).toBe(
    zh('sessions.composer.queued'),
  );
  expect(rows(h).map((row) => text(row))).toEqual([
    expect.stringContaining('first line'),
    expect.stringContaining('two'),
  ]);
  expect(text(rows(h)[0])).not.toContain('second line');
  expect(text(find(rows(h)[0]!, (n) => n.props.className === 'ss-qn'))).toBe('1');
  for (const label of [
    zh('sessions.composer.editQueued'),
    zh('sessions.composer.steerNow'),
    zh('sessions.composer.dropQueued'),
  ])
    expect(buttons(h, label)).toHaveLength(2);
});

it('steers with a queued message now and drops it once delivered', async () => {
  const h = mount();
  buttons(h, zh('sessions.composer.steerNow'))[0]!.props.onClick();
  await h.flush();
  expect(command.mock.calls.map(([c]) => [c.type, c.input, c.expected_revision])).toEqual([
    [
      'session.steer',
      {
        session_id: 'session-a',
        input: 'first line\nsecond line',
        attachments: ['attachment-a'],
        skills: [{ name: 'skill-a' }],
      },
      running.revision,
    ],
  ]);
  expect(useQueued.getState().queued['session-a']).toEqual([two]);
});
