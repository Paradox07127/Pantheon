import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { NeedsYouItem } from '@pantheon/domain';
import type { BoardSnapshot } from '@pantheon/protocol';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
import { NoticeFeed } from '@/components/NoticeFeed';
import { toastManager } from '@/components/Toast';
import { useBoard } from '@/data/board';
import { failureText } from '@/lib/daemon-text';
import { eventCard, needsCard, type NoticeWatch } from '@/data/notice-tiers';
import { DEFAULT_NOTIFICATIONS, setNotificationPrefs } from '@/data/notifications';
import type { DaemonEvent } from '@/data/sync';
import { useShell } from '@/store';
import { zh } from './i18n-setup.js';
import { HookHost } from './web-hook-host.js';
import { mountToastStore } from './web-toast-store.js';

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
    { id: 'beta-lead', project_id: 'beta', native_title: 'Lead' },
    { id: 'beta-story', project_id: 'beta', change_story: { story_id: 'story' } },
  ],
  session_turns: [
    { id: 'turn-login', session_id: 'beta-login', project_id: 'beta' },
    { id: 'turn-docs', session_id: 'beta-docs', project_id: 'beta' },
    { id: 'turn-story', session_id: 'beta-story', project_id: 'beta' },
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

const approval = (
  id: string,
  session_id: string,
  extra: Partial<NeedsYouItem> = {},
): NeedsYouItem => ({
  source: { table: 'approvals', id, revision: 3 },
  kind: 'permission',
  project_id: 'beta',
  session_id,
  status: 'pending',
  created_at: NOW - 2 * 60_000,
  reason: 'permission_requested',
  decision: 'permission',
  actions: [{ command: 'approval.respond', allowed: true }],
  binding: { action: 'Bash', input_summary: 'pnpm db:migrate --env staging' },
  ...extra,
});

const away: NoticeWatch = {
  sessionId: 'beta-other',
  queue: null,
  focused: true,
};

// What a card shows, without the functions it carries.
const shape = (options: object) =>
  Object.fromEntries(
    Object.entries(options).flatMap(([key, value]) =>
      typeof value === 'function'
        ? []
        : key === 'actions'
          ? [[key, (value as { label: string; primary?: boolean }[]).map((a) => a.label)]]
          : [[key, value]],
    ),
  );

const shell = useShell.getState();
let openProjectSession: Mock<(projectId: string, sessionId: string) => void>;
let openSessionGroup: Mock<(group: string) => void>;
beforeEach(() => {
  openProjectSession = vi.fn<(projectId: string, sessionId: string) => void>();
  openSessionGroup = vi.fn<(group: string) => void>();
  useShell.setState({ openProjectSession, openSessionGroup, screen: 'memory' });
});
afterEach(() => {
  useShell.setState(shell);
});

describe('cards for what needs the user', () => {
  it('asks for an approval with the command, the wait start and allow, reject and open', () => {
    const respond = vi.fn();
    const card = needsCard(approval('approval-1', 'beta-login'), board, away, respond)!;
    expect(card.session_id).toBe('beta-login');
    expect(shape(card.options)).toEqual({
      id: 'approval-1',
      heading: 'Fix login',
      event: zh('data.noticeTiers.waitsApproval'),
      command: 'pnpm db:migrate --env staging',
      since: NOW - 2 * 60_000,
      actions: [zh('data.noticeTiers.allowOnce'), zh('data.noticeTiers.reject')],
    });
    expect(card.options.actions!.map((a) => !!a.primary)).toEqual([true, false]);
    card.options.actions![0]!.run();
    card.options.actions![1]!.run();
    expect(
      respond.mock.calls.map(([item, decision, heading]) => [item.source.id, decision, heading]),
    ).toEqual([
      ['approval-1', 'approve', 'Fix login'],
      ['approval-1', 'reject', 'Fix login'],
    ]);
    card.options.open!();
    expect(openProjectSession).toHaveBeenCalledWith('beta', 'beta-login');
  });
});

describe('cards for results and failures', () => {
  const card = (e: DaemonEvent, view = away) => {
    const found = eventCard(e, board, view);
    return found && { group: found.group, ...shape(found.options) };
  };

  it('tells a finished turn and a merge as results that open the session', () => {
    expect(card(event('turn.completed', 'turn-login'))).toEqual({
      group: 'done',
      heading: 'Fix login',
      event: zh('data.noticeTiers.turnDone'),
      tone: 'done',
    });
    expect(
      card(event('session.merged', 'beta-docs', { files: 2, additions: 9, deletions: 1 })),
    ).toEqual({
      group: 'merged',
      heading: 'Write docs',
      event: zh('data.noticeTiers.merged'),
      tone: 'done',
    });
    eventCard(event('turn.completed', 'turn-login'), board, away)!.options.open!();
    expect(openProjectSession).toHaveBeenCalledWith('beta', 'beta-login');
  });
});

type ShownToast = { title?: unknown; transitionStatus?: string; data?: { card?: unknown } };

describe('the notice feed', () => {
  let mounted: ReturnType<typeof mountToastStore>;
  // Every notice the feed sent, including those beyond the viewport's limit.
  const live = () =>
    (mounted.store.state.toasts as ShownToast[]).filter((one) => one.transitionStatus !== 'ending');
  let focused: boolean;
  let command: ReturnType<typeof vi.fn>;
  let props: Parameters<typeof NoticeFeed>[0];
  let host: HookHost<null>;
  const boardState = useBoard.getState();
  const render = (next: Partial<typeof props> = {}) => {
    props = { ...props, ...next };
    host.render();
  };
  const card = (heading: string) =>
    live().find((one) => one.title === heading)?.data?.card as
      | { actions?: { label: string; run: () => void }[]; open?: () => void; summary?: string }
      | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    focused = true;
    vi.stubGlobal('document', { activeElement: null, hasFocus: () => focused });
    command = vi.fn(async () => ({ ok: true, value: {} }));
    vi.stubGlobal('window', { pantheon: { command } });
    useBoard.setState({ board, events: [], resync: 0 });
    mounted = mountToastStore();
    props = { projectId: 'beta', sessions: null, allNeeds: null };
    host = new HookHost(() => NoticeFeed(props));
  });
  afterEach(() => {
    host.unmount();
    toastManager.close();
    mounted.stop();
    useBoard.setState(boardState);
    setNotificationPrefs(DEFAULT_NOTIFICATIONS);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('answers an approval from its card and tells why when the answer fails', async () => {
    render({
      allNeeds: [approval('approval-1', 'beta-login'), approval('approval-3', 'beta-docs')],
    });
    card('Fix login')!.actions![0]!.run();
    await host.flush();
    expect(command).toHaveBeenCalledTimes(1);
    expect(command.mock.calls[0]![0]).toMatchObject({
      type: 'approval.respond',
      input: { approval_id: 'approval-1', decision: 'approve' },
      expected_revision: 3,
    });
    const error = { code: 'approval_not_pending', message: 'gone' };
    command.mockResolvedValueOnce({ ok: false, error });
    card('Write docs')!.actions![1]!.run();
    await host.flush();
    expect(command.mock.calls[1]![0]).toMatchObject({
      input: { approval_id: 'approval-3', decision: 'reject' },
    });
    expect(card('Write docs')?.summary).toBe(failureText(error));
  });
});
