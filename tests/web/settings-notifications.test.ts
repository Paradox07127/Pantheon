import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { NeedsYouItem } from '@pantheon/domain';
import {
  DEFAULT_ATTENTION_DELIVERY,
  type AppSettings,
  type WorkbenchSession,
} from '@pantheon/protocol';
import { mount, nodes, text, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({ board: {} as any }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
    subscribe: () => () => {},
  }),
}));
import {
  DEFAULT_NOTIFICATIONS,
  readNotificationPrefs,
  setNotificationPrefs,
  useNotices,
} from '@/data/notifications';
import { NotificationsPage } from '@/screens/settings/NotificationsPage';
import { useSettingsView } from '@/screens/settings/view';
import { useShell } from '@/store';
import { zh } from './i18n-setup.js';

const say = (id: string) => zh(`settings.notifications.${id}`);

const listed = (id: string): WorkbenchSession => ({
  id,
  created_at: '2026-01-01T00:00:00.000Z',
  title: `title of ${id}`,
  runtime: 'fixture',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: `workspace-${id}`,
  workspace_kind: 'linked_worktree',
  state: 'idle',
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-01-01T00:00:00.000Z',
  changes: null,
  merge: null,
});

const NOW = new Date(2026, 0, 5, 12, 0).getTime();
const approval = (session_id = 'session-b', project_id = 'project-b'): NeedsYouItem => ({
  source: { table: 'approvals', id: `approval-of-${session_id}`, revision: 1 },
  kind: 'permission',
  decision: 'permission',
  project_id,
  session_id,
  status: 'pending',
  created_at: NOW - 60_000,
  reason: 'permission_requested',
  actions: [],
  binding: { action: 'Bash', input_summary: 'pnpm test' },
});
const asks = (session_id: string, project_id: string): NeedsYouItem => ({
  ...approval(session_id, project_id),
  source: { table: 'approvals', id: `question-of-${session_id}`, revision: 1 },
  decision: 'question',
  binding: { action: 'AskUserQuestion' },
  questions: [{ question: 'Which package manager?', header: '', options: [], multiSelect: false }],
});
const question = () => asks('session-b', 'project-b');

const settingsWith = (
  delivery: Partial<AppSettings['attention_delivery']> = {},
  quiet_hours?: AppSettings['quiet_hours'],
): AppSettings => ({
  auto_git_init: true,
  auto_archive_merged: false,
  session_recap: true,
  brief_prose: true,
  attention_delivery: { ...DEFAULT_ATTENTION_DELIVERY, ...delivery },
  ...(quiet_hours && { quiet_hours }),
});

let notify: ReturnType<typeof vi.fn>;
let command: ReturnType<typeof vi.fn>;
let focused: boolean;
let stored: Map<string, string>;
// What the daemon answers app.settings with.
let settings: AppSettings;
// Mounts the notices, reads the daemon's rules, then lists the needs-you items after the first read.
async function list(...items: NeedsYouItem[]) {
  let all: NeedsYouItem[] = [];
  const h = mount(() => useNotices('project-a', [listed('session-a')], all));
  await h.flush();
  all = items;
  h.render();
}
const sentBodies = () => notify.mock.calls.map(([notice]) => notice.body as string);
const saved = () =>
  command.mock.calls
    .map(([sent]) => sent)
    .filter((sent) => sent.type === 'app.settings.set')
    .map((sent) => sent.input);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(NOW);
  notify = vi.fn(async () => {});
  command = vi.fn(async () => ({ ok: true, value: {} }));
  focused = false;
  stored = new Map();
  settings = settingsWith();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  });
  vi.stubGlobal('window', {
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false }),
    pantheon: {
      notify,
      command,
      keepAwake: async () => {},
      onNotificationClick: () => () => {},
      query: async (method: string) => ({
        ok: true,
        value: method === 'app.settings' ? settings : [],
      }),
    },
  });
  vi.stubGlobal('document', { hasFocus: () => focused });
  useShell.setState({ screen: 'memory' });
  mock.board = {
    board: {
      cursor: 0,
      projects: [
        { id: 'project-a', name: 'Alpha' },
        { id: 'project-b', name: 'Beta' },
      ],
      sessions: [],
      session_turns: [{ id: 'turn-a', session_id: 'session-a', project_id: 'project-a' }],
    },
    events: [],
    resync: 0,
    status: { state: 'live' },
    refresh() {},
  };
});
afterEach(() => {
  unmountAll();
  setNotificationPrefs(DEFAULT_NOTIFICATIONS);
  useSettingsView.setState({ page: 'general', query: '' });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('notification preferences', () => {
  it('read unreadable, invalid or old-shaped data as the defaults', () => {
    expect(readNotificationPrefs(null)).toEqual(DEFAULT_NOTIFICATIONS);
    expect(readNotificationPrefs('{not json')).toEqual(DEFAULT_NOTIFICATIONS);
    expect(
      readNotificationPrefs(
        JSON.stringify({
          events: { merged: { system: 'yes', sound: 1 } },
          quiet_hours: 'on',
          quiet_start: '25:00',
        }),
      ),
    ).toEqual(DEFAULT_NOTIFICATIONS);
    expect(
      readNotificationPrefs(
        JSON.stringify({
          modes: { needs_you: 'off', turn_end: 'off', failure: 'off', decision: 'off' },
          foreground: true,
        }),
      ),
    ).toEqual(DEFAULT_NOTIFICATIONS);
  });
});

describe('notices by kind of decision and delivery', () => {
  it('sends nothing for a kind of decision set to brief or never, and still sends the others', async () => {
    settings = settingsWith({ question: 'brief' });
    await list(question(), approval());
    expect(sentBodies()).toEqual(['pnpm test']);
    notify.mockClear();
    settings = settingsWith({ permission: 'never' });
    await list(question(), approval());
    expect(sentBodies()).toEqual(['Which package manager?']);
  });
});

describe('the notifications page', () => {
  const page = async () => {
    const host = mount(() => NotificationsPage());
    await host.flush();
    return host;
  };
  // A save waits on the command and then on its answer.
  const settle = async (host: { flush: () => Promise<unknown> }) => {
    await host.flush();
    await host.flush();
  };
  // The radio group each delivery choice draws.
  const groups = (tree: unknown) =>
    nodes(tree as ReactNode)
      .filter((n) => typeof n.type === 'function' && n.type.name === 'DeliveryChoice')
      .map((n) => (n.type as (props: unknown) => ReactElement<any>)(n.props));
  const group = (tree: unknown, label: string) =>
    groups(tree).find((g) => g.props['aria-label'] === label)!;

  it('lists each kind of decision and merges by name with the stored choice chosen, then the locked row', async () => {
    settings = settingsWith({ question: 'brief', permission: 'never' });
    const all = groups((await page()).value);
    expect(all.map((g) => [g.props['aria-label'], g.props.value])).toEqual([
      [say('question'), 'brief'],
      [say('permission'), 'never'],
      [say('budget'), 'now'],
      [say('other'), 'now'],
      [say('merged'), 'brief'],
      [say('overdueQuestion'), 'now'],
    ]);
    expect(
      nodes(all[0]!.props.children).map((n) => [n.props.value, text(n.props.children)]),
    ).toEqual([
      ['now', say('now')],
      ['brief', say('brief')],
      ['never', say('never')],
    ]);
  });

  it('sends only the kind chosen when a choice changes', async () => {
    const host = await page();
    group(host.value, say('question')).props.onValueChange('brief');
    await settle(host);
    expect(saved()).toEqual([{ attention_delivery: { question: 'brief' } }]);
    expect(group(host.value, say('question')).props.value).toBe('brief');
    expect(group(host.value, say('permission')).props.value).toBe('now');
  });
});
