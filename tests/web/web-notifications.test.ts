import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NeedsYouItem } from '@pantheon/domain';
import type { BoardSnapshot } from '@pantheon/protocol';
import { useCurrentProject } from '@/data/current-project';
import { badgeCount, eventNotice, liveNotices, openNotice } from '@/data/notifications';
import type { DaemonEvent } from '@/data/sync';
import { useShell } from '@/store';
import { zh, zhf } from './i18n-setup.js';

const board = {
  cursor: 0,
  projects: [
    { id: 'alpha', name: 'Alpha app' },
    { id: 'beta', name: 'Beta app' },
  ],
  sessions: [
    { id: 'alpha-shown', project_id: 'alpha', native_title: 'Shown work' },
    { id: 'alpha-other', project_id: 'alpha', native_title: 'Other work' },
    { id: 'beta-login', project_id: 'beta', native_title: 'Fix login' },
    { id: 'beta-story', project_id: 'beta', change_story: { story_id: 'story' } },
    { id: 'alpha-baseline', project_id: 'alpha', native_title: 'Survey', baseline: { id: 'b' } },
    { id: 'beta-baseline', project_id: 'beta', native_title: 'Survey', baseline: { id: 'b' } },
  ],
  session_turns: [
    { id: 'turn-alpha-shown', session_id: 'alpha-shown', project_id: 'alpha' },
    { id: 'turn-alpha-other', session_id: 'alpha-other', project_id: 'alpha' },
    { id: 'turn-beta', session_id: 'beta-login', project_id: 'beta' },
    { id: 'turn-story', session_id: 'beta-story', project_id: 'beta' },
    { id: 'turn-alpha-baseline', session_id: 'alpha-baseline', project_id: 'alpha' },
    { id: 'turn-beta-baseline', session_id: 'beta-baseline', project_id: 'beta' },
  ],
  workspaces: [],
} as unknown as BoardSnapshot;

let sequence = 0;
const event = (
  kind: string,
  aggregate_id: string,
  payload: unknown = {},
  project_id = 'beta',
): DaemonEvent => ({
  sequence: ++sequence,
  event_id: `event-${sequence}`,
  kind,
  aggregate_id,
  aggregate_revision: 1,
  project_id,
  causation_id: '',
  created_at: sequence,
  payload,
});

const detail = (reason: string, detail: string) =>
  zhf('data.notifications.reasonDetail', { reason: zh(reason), detail });

const login = { project_id: 'beta', session_id: 'beta-login' };

describe('event notices', () => {
  it('gives each kind its text and its project and session as the target', () => {
    const notice = (e: DaemonEvent) => eventNotice(e, board);
    expect(notice(event('turn.completed', 'turn-beta'))).toEqual({
      title: 'Beta app, Fix login',
      body: zh('data.notifications.turnEnded'),
      target: login,
      silent: true,
    });
    expect(notice(event('turn.failed', 'turn-beta', { error: 'adapter crashed' }))).toEqual({
      title: 'Beta app, Fix login',
      body: zhf('data.notifications.turnFailedWith', { error: 'adapter crashed' }),
      target: login,
    });
    expect(
      notice(
        event('session.gate_checked', 'beta-login', {
          results: [
            { name: 'lint', exit_code: 0, timed_out: false },
            { name: 'test', exit_code: 1, timed_out: false },
          ],
        }),
      ),
    ).toEqual({
      title: 'Beta app, Fix login',
      body: detail('data.reason.gateFailed', 'test'),
      target: login,
    });
    expect(
      notice(
        event('session.merged', 'beta-login', {
          branch: 'pantheon/login',
          files: 3,
          additions: 10,
          deletions: 2,
        }),
      ),
    ).toEqual({
      title: 'Beta app, Fix login',
      body: '已合并：3 个文件 +10 −2',
      target: login,
      silent: true,
    });
    expect(
      notice(
        event('session.merge_blocked', 'beta-login', { state: 'blocked', reason: 'no_changes' }),
      ),
    ).toEqual({
      title: 'Beta app, Fix login',
      body: detail('data.reason.mergeBlocked', zh('data.reason.noChanges')),
      target: login,
    });
  });

  it('tells the user what a bot told them, under the project and bot name, opening the bot session', () => {
    const withBots = {
      ...board,
      projects: [{ id: 'beta', name: 'Beta app', bots: [{ id: 'ship', name: 'Shipper' }] }],
    } as unknown as BoardSnapshot;
    const told = (bot_id: string) =>
      event('bot.told', 'message', {
        bot_id,
        session_id: 'bot-session',
        message_id: 'message',
        text: 'The export is merged',
      });
    const target = { project_id: 'beta', session_id: 'bot-session' };
    expect(eventNotice(told('ship'), withBots)).toEqual({
      title: 'Beta app, Shipper',
      body: 'The export is merged',
      target,
      silent: true,
    });
    expect(eventNotice(told('gone'), withBots)).toEqual({
      title: 'Beta app',
      body: 'The export is merged',
      target,
      silent: true,
    });
  });
});

describe('live notices', () => {
  it('skips the events present at start and notifies the ones after it once', () => {
    const before = [event('turn.completed', 'turn-beta')];
    const start = liveNotices(null, { board, events: before, resync: 0 });
    expect(start.notices).toEqual([]);
    const ended = event('turn.failed', 'turn-beta', { error: 'boom' });
    const next = liveNotices(start.cursor, { board, events: [...before, ended], resync: 0 });
    expect(next.notices.map((n) => n.body)).toEqual([
      zhf('data.notifications.turnFailedWith', { error: 'boom' }),
    ]);
    const again = liveNotices(next.cursor, {
      board,
      events: [...before, ended, { ...ended }],
      resync: 0,
    });
    expect(again.notices).toEqual([]);
  });
});

const item = (project_id: string, table: 'approvals' | 'sessions', id: string): NeedsYouItem => ({
  source: { table, id, revision: 1 },
  kind: table === 'approvals' ? 'permission' : 'session.failed',
  project_id,
  status: 'pending',
  created_at: 0,
  reason: table === 'approvals' ? 'permission_requested' : 'session_failed',
  decision: table === 'approvals' ? 'permission' : 'other',
  actions: [],
});

describe('dock badge', () => {
  it('counts the requests waiting in every project, and not the other needs-you items', () => {
    const items = [
      item('alpha', 'approvals', 'a1'),
      item('alpha', 'sessions', 'alpha-other'),
      item('beta', 'approvals', 'b1'),
      item('beta', 'sessions', 'beta-login'),
    ];
    expect(badgeCount(items)).toBe(2);
  });
});

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
}

describe('notification click', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage());
    useCurrentProject.setState({ projectId: 'alpha' });
    useShell.setState({
      screen: 'memory',
      sessionId: null,
      sessionRestored: false,
      history: [
        {
          projectId: 'alpha',
          screen: 'memory',
          sessionId: null,
        },
      ],
      historyIndex: 0,
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('opens the project and session of the notice in one navigation', () => {
    openNotice(login);
    expect(useCurrentProject.getState().projectId).toBe('beta');
    const shell = useShell.getState();
    expect({ screen: shell.screen, session: shell.sessionId }).toEqual({
      screen: 'sessions',
      session: 'beta-login',
    });
    expect(shell.history).toMatchObject([
      { projectId: 'alpha', screen: 'memory', sessionId: null },
      { projectId: 'beta', screen: 'sessions', sessionId: 'beta-login' },
    ]);
  });
});
