import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { NeedsYouItem } from '@pantheon/domain';
import {
  DEFAULT_ATTENTION_DELIVERY,
  type AppSettings,
  type BoardSnapshot,
  type NotificationTarget,
  type WorkbenchSession,
} from '@pantheon/protocol';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
import { NoticeFeed } from '@/components/NoticeFeed';
import { toastManager } from '@/components/Toast';
import { useBoard } from '@/data/board';
import { focusRequest, wantedRequest } from '@/data/focus-request';
import {
  badgeCount,
  DEFAULT_NOTIFICATIONS,
  setNotificationPrefs,
  useNotices,
} from '@/data/notifications';
import type { DaemonEvent, SyncView } from '@/data/sync';
import { useShell } from '@/store';
import { mount, unmountAll, type HookHost } from './web-hook-host.js';
import { mountToastStore } from './web-toast-store.js';
import './i18n-setup.js';

const NOW = new Date(2026, 10, 13, 9).getTime();

const board = {
  cursor: 0,
  projects: [
    { id: 'alpha', name: 'Alpha app' },
    { id: 'beta', name: 'Beta app' },
  ],
  sessions: [
    { id: 'beta-login', project_id: 'beta', native_title: 'Fix login' },
    { id: 'beta-docs', project_id: 'beta', native_title: 'Write docs' },
  ],
  session_turns: [
    { id: 'turn-login', session_id: 'beta-login', project_id: 'beta' },
    { id: 'turn-docs', session_id: 'beta-docs', project_id: 'beta' },
  ],
  workspaces: [],
} as unknown as BoardSnapshot;

let sequence = 0;
const event = (kind: string, aggregate_id: string, payload: unknown = {}): DaemonEvent => ({
  sequence: ++sequence,
  event_id: `event-${sequence}`,
  kind,
  aggregate_id,
  aggregate_revision: 1,
  project_id: 'beta',
  causation_id: '',
  created_at: sequence,
  payload,
});
const turnFailed = () => event('turn.failed', 'turn-login', { error: 'adapter crashed' });

const need = (id: string, extra: Partial<NeedsYouItem> = {}): NeedsYouItem => ({
  source: { table: 'approvals', id, revision: 3 },
  kind: 'permission',
  project_id: 'beta',
  session_id: 'beta-login',
  status: 'pending',
  created_at: NOW - 60_000,
  reason: 'permission_requested',
  decision: 'permission',
  actions: [{ command: 'approval.respond', allowed: true }],
  binding: { action: 'Bash', input_summary: 'pnpm db:migrate --env staging' },
  ...extra,
});

const session = (
  id: string,
  state: WorkbenchSession['state'],
  extra: Partial<WorkbenchSession> = {},
): WorkbenchSession => ({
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
  changes: { files: 1, additions: 4, deletions: 1 },
  merge: null,
  ...extra,
});

const shell = useShell.getState();
const boardState = useBoard.getState();
let notify: Mock;
let appFocused: Mock<() => Promise<boolean>>;
let pageFocused: boolean;
let click: ((target: NotificationTarget) => void) | null;
let storage: ((e: { key: string | null; newValue: string | null }) => void)[];
let openProjectSession: Mock<(projectId: string, sessionId: string) => void>;
let cards: ReturnType<typeof mountToastStore>;
let props: {
  sessions: readonly WorkbenchSession[] | null;
  items: readonly NeedsYouItem[] | null;
};
// What the daemon answers app.settings with.
let appSettings: Pick<AppSettings, 'attention_delivery' | 'quiet_hours'>;
// The session list each project's read answers with.
let lists: Record<string, readonly WorkbenchSession[]>;
let host: HookHost<null>;

const render = (next: Partial<typeof props> = {}) => {
  props = { ...props, ...next };
  host.render();
};
const deliver = (...events: DaemonEvent[]) => {
  useBoard.setState({ events: [...useBoard.getState().events, ...events] } as Partial<SyncView>);
  render();
};
const settle = async () => {
  await host.flush();
  await vi.advanceTimersByTimeAsync(2000);
  await host.flush();
};
const sent = () => notify.mock.calls.map(([notice]) => notice);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  notify = vi.fn(async () => {});
  appFocused = vi.fn(async () => false);
  pageFocused = true;
  click = null;
  storage = [];
  appSettings = { attention_delivery: DEFAULT_ATTENTION_DELIVERY };
  vi.stubGlobal('localStorage', {
    getItem: () => null,
    setItem() {},
    removeItem() {},
  });
  vi.stubGlobal('window', {
    pantheon: {
      notify,
      appFocused,
      keepAwake: async () => {},
      command: async () => ({ ok: true, value: {} }),
      query: async (method: string, params: { project_id: string }) => ({
        ok: true,
        value: method === 'app.settings' ? appSettings : (lists[params.project_id] ?? []),
      }),
      onNotificationClick: (listener: (target: NotificationTarget) => void) => {
        click = listener;
        return () => {};
      },
    },
    addEventListener: (type: string, listener: never) => {
      if (type === 'storage') storage.push(listener);
    },
    removeEventListener: (type: string, listener: never) => {
      if (type === 'storage') storage = storage.filter((l) => l !== listener);
    },
  });
  vi.stubGlobal('document', { activeElement: null, hasFocus: () => pageFocused });
  openProjectSession = vi.fn<(projectId: string, sessionId: string) => void>();
  useShell.setState({ openProjectSession, screen: 'memory' });
  useBoard.setState({ board, events: [], resync: 0 } as Partial<SyncView>);
  cards = mountToastStore();
  props = {
    sessions: [session('beta-login', 'running'), session('beta-docs', 'running')],
    items: [],
  };
  lists = { alpha: [], beta: props.sessions! };
  host = mount(() => {
    useNotices('beta', props.sessions, props.items);
    return NoticeFeed({ projectId: 'beta', sessions: props.sessions, allNeeds: props.items });
  });
});
afterEach(() => {
  unmountAll();
  toastManager.close();
  cards.stop();
  useShell.setState(shell);
  useBoard.setState(boardState);
  setNotificationPrefs(DEFAULT_NOTIFICATIONS);
  focusRequest(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('system notifications and in-app cards', () => {
  it('sends system notifications in the background and keeps only the cards that need the user', async () => {
    render({ items: [need('approval-1')] });
    deliver(turnFailed());
    await settle();
    expect(sent().map((n) => n.title)).toEqual(['Fix login 等你审批', 'Beta app, Fix login']);
    expect(cards.shown()).toEqual(['Fix login']);
  });

  it('titles an approval with its session and gives its command as the body, without buttons', async () => {
    render({ items: [need('approval-1')] });
    await settle();
    expect(sent()).toEqual([
      {
        title: 'Fix login 等你审批',
        body: 'pnpm db:migrate --env staging',
        target: { project_id: expect.stringMatching(/^beta\n/), session_id: 'beta-login' },
      },
    ]);
  });
});

describe('the dock badge', () => {
  it('counts only what waits for an answer: pending requests', () => {
    const items: NeedsYouItem[] = [
      need('approval-1'),
      need('approval-2', { project_id: 'alpha', questions: [] }),
      need('undelivered', { status: 'undelivered', reason: 'answer_undelivered' }),
      ...(
        [
          ['session.failed', 'session_failed'],
          ['session.gate_failed', 'gate_failed'],
          ['session.merge_blocked', 'merge_blocked'],
        ] as const
      ).map(([kind, reason]) =>
        need(kind, { source: { table: 'sessions', id: kind, revision: 1 }, kind, reason }),
      ),
    ];
    expect(badgeCount(items)).toBe(2);
  });
});
describe('a click on a system notification', () => {
  it('opens the session and asks for its waiting request card', async () => {
    render({ items: [need('approval-1')] });
    await settle();
    expect(sent()[0]!.target).toEqual({
      project_id: expect.stringMatching(/^beta\n/),
      session_id: 'beta-login',
    });
    click!(sent()[0]!.target);
    expect(openProjectSession).toHaveBeenCalledWith('beta', 'beta-login');
    expect(wantedRequest()).toBe('approval-1');
  });
});
