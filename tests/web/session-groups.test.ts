import { describe, expect, it, vi } from 'vitest';
import type { WorkbenchSession } from '@pantheon/protocol';
import { zh } from './i18n-setup.js';
const mock = vi.hoisted(() => ({ board: {} as any, shell: {} as any }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({
  useShell: Object.assign((selector: any) => selector(mock.shell), {
    getState: () => mock.shell,
  }),
}));
import { groupWorkbenchSessions } from '@/screens/sessions/model';
import { parentOf, sidebarGroups } from '@/screens/sessions/session-groups';

const AT = '2026-01-01T00:00:00.000Z';
const session = (
  id: string,
  state: WorkbenchSession['state'],
  extra: Partial<WorkbenchSession> = {},
): WorkbenchSession => ({
  id,
  created_at: AT,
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
  last_activity_at: AT,
  changes: null,
  merge: null,
  ...extra,
});

describe('session list groups', () => {
  it('orders the groups needs you, working, to review, snoozed, merged, ended, archived and folds the last three', () => {
    const groups = groupWorkbenchSessions([
      session('archived', 'idle', { archived_at: AT }),
      session('ended', 'idle'),
      session('merged', 'merged'),
      session('snoozed', 'idle', { snoozed_at: AT }),
      session('review', 'ready'),
      session('working', 'running'),
      session('waiting', 'waiting'),
    ]);
    expect(groups.map((g) => [g.key, g.label, g.folded])).toEqual(
      (
        [
          ['waiting', false],
          ['working', false],
          ['review', false],
          ['snoozed', false],
          ['merged', true],
          ['ended', true],
          ['archived', true],
        ] as const
      ).map(([key, folded]) => [key, zh(`sessions.model.group.${key}`), folded]),
    );
  });
});

describe('session parents', () => {
  it('nests a session under the session that spawned it', () => {
    const lead = session('lead', 'idle');
    const worker = session('worker', 'running', { spawned_by: { session_id: 'lead' } });
    expect(parentOf(worker)).toBe('lead');
    const rows = sidebarGroups([lead, worker], {
      grouping: 'lead',
      sort: 'activity',
      archived: false,
    }).flatMap((group) => group.rows);
    expect(rows.map((row) => [row.session.id, row.children.map((child) => child.id)])).toEqual([
      ['lead', ['worker']],
    ]);
  });
});
