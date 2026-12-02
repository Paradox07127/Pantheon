import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { Session } from '@pantheon/domain';
import type { WorkbenchSession } from '@pantheon/protocol';
import { Menu } from '../../apps/web/node_modules/@base-ui/react/menu/index.mjs';
import {
  find,
  type HookHost,
  mount as host,
  named,
  nodes,
  text,
  unmountAll,
} from './web-hook-host.js';
import { zh } from './i18n-setup.js';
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
import type { TranscriptItem, TurnView } from '@/data/transcript';
import { useQueued } from '@/screens/sessions/parts';
import { SessionCompose } from '@/screens/sessions/SessionsScreen';

const NOW = Date.parse('2026-11-14T10:00:00.000Z');

const listed: WorkbenchSession = {
  id: 'session-a',
  created_at: '2026-01-01T00:00:00.000Z',
  title: 'title of session-a',
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: 'workspace-a',
  workspace_kind: 'linked_worktree',
  state: 'running',
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-01-01T00:00:00.000Z',
  changes: null,
  merge: null,
};
const running: Session = {
  id: 'session-a',
  revision: 2,
  project_id: 'project-a',
  runtime: 'claude',
  state: 'running',
  turn_count: 1,
};
const turn = (items: TranscriptItem[], started = NOW - 5_000): TurnView => ({
  turn: {
    id: 'turn-a',
    revision: 1,
    project_id: 'project-a',
    session_id: 'session-a',
    input: 'Build it',
    kind: 'send',
    delivery: 'delivered',
    state: 'running',
  },
  at: started,
  started_at: started,
  ended_at: null,
  text: '',
  usage: null,
  end: null,
  items,
});
const done = (id: string): TranscriptItem => ({
  kind: 'tool',
  id,
  name: 'Read',
  input: { file_path: 'a.ts' },
  ok: true,
  started_at: NOW - 4_000,
});

let session: Session;
let command: ReturnType<typeof vi.fn>;
const mount = (
  props: {
    running?: TurnView | null;
    waiting?: 'approval' | 'question' | null;
    listed?: WorkbenchSession;
  } = {},
) => host(() => SessionCompose({ session, listed, title: 'title of session-a', ...props }));
const box = (h: HookHost<any>) => find(h.value, (n) => n.type === 'textarea');
/** The status line above the box, drawn with the props the composer gave it. */
function statusLine(h: HookHost<any>) {
  const element = named(h.value, 'ComposeStatus');
  return host(() => (element.type as (props: unknown) => ReactNode)(element.props)).value;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  session = running;
  useDrafts.setState({ drafts: {}, answers: {} });
  useQueued.setState({ queued: {}, failures: {} });
  mock.board = {
    status: { state: 'live' },
    board: { cursor: 1, projects: [] },
    events: [],
    resync: 0,
    refresh() {},
  };
  command = vi.fn(async () => ({ ok: true, value: {} }));
  vi.stubGlobal('window', {
    pantheon: {
      command,
      query: vi.fn(async (method: string, params: Record<string, string>) =>
        method === 'extensions.inventory'
          ? {
              ok: true,
              value: {
                runtime: params.runtime,
                mcp_servers: [],
                plugins: [],
                skills: [
                  { id: 'skill-a', name: 'skill-a', enabled: true },
                  { id: 'skill-b', name: 'skill-b', enabled: true },
                ],
                apps: false,
                connectors: [],
                hooks: [],
              },
            }
          : { ok: true, value: [] },
      ),
    },
    addEventListener() {},
    removeEventListener() {},
  });
  vi.stubGlobal('navigator', { userAgent: 'Macintosh' });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('status line above the box', () => {
  it('writes the newest sentence of the reply with a caret', () => {
    const line = statusLine(
      mount({
        running: turn([done('read-a'), { kind: 'text', text: 'Read it. Now the order of' }]),
      }),
    );
    expect(text(line)).toContain('Now the order of');
    expect(text(line)).not.toContain('Read it.');
    expect(nodes(line).some((n) => n.props.className === 'cp-crt')).toBe(true);
  });
});

describe('add menu', () => {
  it('offers the skills with their count and opens them in the box', async () => {
    session = { ...running, state: 'open' };
    const h = mount();
    await h.flush();
    const item = find(
      h.value,
      (n) => n.type === Menu.Item && text(n).startsWith(zh('sessions.composeDock.skills')),
    );
    expect(text(find(item, (n) => n.props.className === 'cp-ct'))).toBe('2');
    item.props.onClick();
    h.render();
    expect(box(h).props.value).toBe('/');
  });

  it('switches plan mode on and off and shows it as a chip in the row', async () => {
    session = { ...running, state: 'open' };
    const h = mount();
    const plan = () =>
      find(
        h.value,
        (n) => n.type === Menu.CheckboxItem && text(n) === zh('sessions.composeDock.planMode'),
      );
    expect(plan().props.checked).toBe(false);
    plan().props.onCheckedChange(true);
    await h.flush();
    expect(command.mock.calls.map(([c]) => [c.type, c.input])).toEqual([
      ['session.setPermissionMode', { session_id: 'session-a', permission_mode: 'plan' }],
    ]);
    const on = mount({ listed: { ...listed, permission_mode: 'plan' } });
    expect(text(find(on.value, (n) => n.props.className === 'chip cp-chip'))).toBe(
      zh('sessions.composeDock.planMode'),
    );
  });
});
