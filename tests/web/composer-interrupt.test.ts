import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { Session } from '@pantheon/domain';
import type { WorkbenchSession } from '@pantheon/protocol';
import { find, HookHost, named, text, mount as host, unmountAll } from './web-hook-host.js';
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
import { buildTranscript } from '@/data/transcript';
import { useDrafts } from '@/data/drafts';
import { DEFAULT_LOOK, setLook } from '@/data/layout';
import { usePrefill, useQueued } from '@/screens/sessions/parts';
import { SessionCompose } from '@/screens/sessions/SessionsScreen';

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
const turn = buildTranscript(
  [
    {
      id: 'turn-a',
      revision: 1,
      project_id: 'project-a',
      session_id: 'session-a',
      input: 'Build it',
      kind: 'send',
      delivery: 'delivered',
      state: 'running',
    },
  ],
  [
    {
      sequence: 1,
      event_id: 'event-1',
      kind: 'agent.tool.started',
      aggregate_id: 'session-a',
      aggregate_revision: 1,
      project_id: 'project-a',
      causation_id: 'cause',
      created_at: Date.now() - 14_000,
      payload: {
        turn_id: 'turn-a',
        tool_call_id: 'call-a',
        name: 'Bash',
        input: { command: 'pnpm test' },
      },
    },
  ] as any,
).turns[0]!;

let session: Session;
let command: ReturnType<typeof vi.fn>;
const mount = (extra: { waiting?: 'approval' | 'question' | null } = {}) =>
  host(() =>
    SessionCompose({ session, listed, title: 'title of session-a', running: turn, ...extra }),
  );
const box = (h: HookHost<any>) => find(h.value, (n) => n.type === 'textarea');
function press(h: HookHost<any>, key: string, mods: { metaKey?: boolean } = {}) {
  const preventDefault = vi.fn();
  box(h).props.onKeyDown({
    key,
    metaKey: mods.metaKey ?? false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    nativeEvent: { isComposing: false },
    preventDefault,
  });
  h.render();
  return preventDefault.mock.calls.length > 0;
}
function type(h: HookHost<any>, input: string) {
  box(h).props.onChange({ target: { value: input } });
  h.render();
}
/** The status line above the box, drawn with the props the composer gave it. */
function statusLine(h: HookHost<any>) {
  const element = named(h.value, 'ComposeStatus');
  return host(() => (element.type as (props: unknown) => ReactNode)(element.props));
}
const sent = () => command.mock.calls.map(([c]) => [c.type, c.input]);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  session = running;
  useDrafts.setState({ drafts: {}, answers: {} });
  useQueued.setState({ queued: {}, failures: {} });
  usePrefill.setState({ prefill: {} });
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
  vi.stubGlobal('navigator', { userAgent: 'Macintosh' });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
});
afterEach(() => {
  unmountAll();
  setLook(DEFAULT_LOOK);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Esc in the composer', () => {
  it('interrupts only on a second Esc within 1.5 seconds', async () => {
    const h = mount();
    expect(press(h, 'Escape')).toBe(true);
    await h.flush();
    expect(command).not.toHaveBeenCalled();
    expect(text(statusLine(h).value)).toContain('再按一次 Esc 打断');
    vi.advanceTimersByTime(1_000);
    h.render();
    press(h, 'Escape');
    await h.flush();
    expect(sent()).toEqual([['session.interrupt', { session_id: 'session-a' }]]);
  });
});

describe('Enter while a turn runs', () => {
  it('queues on Enter and leaves the turn alone', async () => {
    const h = mount();
    type(h, 'after this');
    expect(press(h, 'Enter')).toBe(true);
    await h.flush();
    expect(useQueued.getState().queued['session-a']).toEqual([
      { text: 'after this', attachments: [], skills: [] },
    ]);
    expect(box(h).props.value).toBe('');
    expect(command).not.toHaveBeenCalled();
  });
});
