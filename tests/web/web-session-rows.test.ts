import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { WorkbenchSession } from '@pantheon/protocol';
import {
  groupWorkbenchSessions,
  readSessionView,
  sidebarGroups,
  type SessionListView,
} from '@/screens/sessions/model';
import { SessionListRow } from '@/screens/sessions/SessionsScreen';
import { zh } from './i18n-setup.js';

const group = (key: string) => zh(`sessions.model.group.${key}`);

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

const session = (
  id: string,
  state: WorkbenchSession['state'],
  extra: Partial<WorkbenchSession> = {},
): WorkbenchSession => ({
  id,
  created_at: at(0),
  title: `title of ${id}`,
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: `workspace-${id}`,
  workspace_kind: 'linked_worktree',
  state,
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: at(0),
  changes: null,
  merge: null,
  ...extra,
});

beforeAll(() => vi.stubGlobal('navigator', { userAgent: 'Macintosh' }));
afterAll(() => vi.unstubAllGlobals());

const ids = (list: readonly { session: WorkbenchSession }[]) => list.map((row) => row.session.id);
const view = (extra: Partial<SessionListView> = {}): SessionListView => ({
  grouping: 'state',
  sort: 'activity',
  archived: false,
  ...extra,
});

describe('session list groups by state', () => {
  const list = [
    session('idle', 'idle'),
    session('failed', 'failed'),
    session('gate-failed', 'ready', {
      gate: { state: 'failed', passed: 0, failed: 0, running: 0, finished_at: at(0) },
    }),
    session('blocked', 'ready', { merge: { state: 'blocked', reason: 'local_changes' } }),
    session('pinned-failed', 'failed', { pinned_at: at(0) }),
    session('archived-pinned', 'idle', { pinned_at: at(0), archived_at: at(0) }),
    session('waiting', 'waiting', { waiting: 1, waiting_kind: 'approval' }),
    session('reconciling', 'idle', { reconciling: true }),
    session('starting', 'starting'),
    session('running', 'running'),
    session('merging', 'merging'),
    session('stopping', 'idle', { stopping: true }),
    session('ready', 'ready'),
    session('merged', 'merged'),
    session('discarded', 'discarded'),
    session('done', 'done'),
  ];

  it('puts each session in the first group it qualifies for, in group order', () => {
    expect(
      groupWorkbenchSessions(list).map((g) => [
        g.key,
        g.label,
        g.folded,
        ids(g.sessions.map((s) => ({ session: s }))),
      ]),
    ).toEqual([
      [
        'waiting',
        group('waiting'),
        false,
        ['pinned-failed', 'failed', 'gate-failed', 'blocked', 'waiting', 'reconciling'],
      ],
      ['working', group('working'), false, ['starting', 'running', 'merging', 'stopping']],
      ['review', group('review'), false, ['ready']],
      ['merged', group('merged'), true, ['merged']],
      ['ended', group('ended'), true, ['idle', 'discarded', 'done']],
      ['archived', group('archived'), true, ['archived-pinned']],
    ]);
  });
});

describe('session list grouped by origin', () => {
  const list = [
    session('alone', 'idle', { last_activity_at: at(3) }),
    session('lead', 'idle', { title: 'Lead', last_activity_at: at(1) }),
    session('task', 'running', { forked_from: { session_id: 'lead' }, last_activity_at: at(2) }),
    session('review', 'running', { forked_from: { session_id: 'task' }, last_activity_at: at(1) }),
    session('fork', 'failed', { forked_from: { session_id: 'lead' }, last_activity_at: at(0) }),
    session('orphan', 'running', { forked_from: { session_id: 'gone' }, last_activity_at: at(4) }),
    session('merged', 'merged', { last_activity_at: at(5) }),
    session('shelved', 'merged', { archived_at: at(0) }),
  ];

  it('lists trees of who forked whom without a header, then the finished ones folded', () => {
    expect(
      sidebarGroups(list, view({ grouping: 'lead' })).map((g) => [
        g.key,
        g.label,
        g.folded,
        g.bare ?? false,
        g.rows.map((r) => [r.session.id, r.children.map((c) => c.id)]),
      ]),
    ).toEqual([
      [
        'tree',
        '',
        false,
        true,
        [
          ['orphan', []],
          ['alone', []],
          ['lead', ['task', 'review', 'fork']],
        ],
      ],
      ['ended', group('ended'), true, false, [['merged', []]]],
    ]);
  });
});

describe('stored list view', () => {
  it('reads the stored grouping, sort and archived switch, and the default for anything else', () => {
    const fallback = { grouping: 'lead', sort: 'activity', archived: false };
    expect(readSessionView(null)).toEqual(fallback);
    expect(readSessionView('{not json')).toEqual(fallback);
    expect(readSessionView('null')).toEqual(fallback);
    expect(readSessionView('{"grouping":"tree","sort":"size","archived":"yes"}')).toEqual(fallback);
    expect(readSessionView('{"grouping":"lead","sort":"title"}')).toEqual({
      grouping: 'lead',
      sort: 'title',
      archived: false,
    });
    expect(readSessionView('{"grouping":"time","archived":true}')).toEqual({
      grouping: 'time',
      sort: 'activity',
      archived: true,
    });
  });
});

describe('session row', () => {
  const render = (
    s: WorkbenchSession,
    extra: { on?: boolean; unread?: boolean; number?: number } = {},
  ) =>
    renderToStaticMarkup(
      createElement(SessionListRow, {
        session: s,
        on: extra.on ?? false,
        unread: extra.unread,
        number: extra.number,
        now: Date.parse(at(5)),
        onSelect() {},
      }),
    );
  const rowButton = (html: string) =>
    /<button[^>]*class="ss-row[^"]*"[^>]*>.*?<\/button>/.exec(html)![0];

  const busy = session('a', 'waiting', {
    runtime: 'codex',
    waiting: 2,
    waiting_kind: 'approval',
    changes: { files: 2, additions: 48, deletions: 12 },
    gate: { state: 'failed', passed: 0, failed: 0, running: 0, finished_at: at(1) },
    last_activity_at: at(3),
  });

  it('names the row by title, runtime, state, waiting count and gate, and marks the selected one', () => {
    const button = rowButton(render(busy, { on: true }));
    expect(button).toContain('aria-label="title of a，Codex，待批准，待处理 2，门禁失败"');
    expect(button).toContain('aria-current="true"');
    expect(rowButton(render(busy))).not.toContain('aria-current');
  });
});
