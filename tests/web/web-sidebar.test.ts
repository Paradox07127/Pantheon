import { describe, expect, it } from 'vitest';
import type { WorkbenchSession } from '@pantheon/protocol';
import { readLayout } from '@/data/layout';
import { sidebarGroups } from '@/screens/sessions/model';

const BY_STATE = { grouping: 'state', sort: 'activity', archived: false } as const;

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
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-01-01T00:00:00.000Z',
  changes: null,
  merge: null,
  ...extra,
});

const shape = (list: WorkbenchSession[]) =>
  sidebarGroups(list, BY_STATE).map((group) => ({
    key: group.key,
    rows: group.rows.map((row) => [row.session.id, row.children.map((c) => c.id)]),
  }));

describe('sidebarGroups', () => {
  const split = [
    { key: 'working', rows: [['task', []]] },
    { key: 'review', rows: [['lead', []]] },
  ];
  it.each([
    [
      'groups a running spawned session by its own state even while its spawner is ready',
      [
        session('lead', 'ready'),
        session('task', 'running', { spawned_by: { session_id: 'lead' } }),
      ],
      split,
    ],
    [
      'groups a spawned session by its own state when its spawner is not listed',
      [
        session('lead', 'ready'),
        session('task', 'running', { spawned_by: { session_id: 'gone' } }),
      ],
      split,
    ],
    [
      'keeps an active spawned session out of the group of its settled spawner',
      [
        session('second', 'waiting', { spawned_by: { session_id: 'lead' } }),
        session('lead', 'idle'),
        session('first', 'merged', { spawned_by: { session_id: 'lead' } }),
      ],
      [
        { key: 'waiting', rows: [['second', []]] },
        { key: 'merged', rows: [['first', []]] },
        { key: 'ended', rows: [['lead', []]] },
      ],
    ],
  ])('%s', (_name, list, groups) => {
    expect(shape(list)).toEqual(groups);
  });
});

describe('stored sidebar', () => {
  const readSidebar = (raw: string | null) =>
    readLayout(raw === null ? null : `{"sidebar":${raw}}`).sidebar;

  it('reads the default for nothing stored, bad JSON and missing fields', () => {
    const fallback = { collapsed: false, width: 248 };
    expect(readSidebar(null)).toEqual(fallback);
    expect(readSidebar('{not json')).toEqual(fallback);
    expect(readSidebar('null')).toEqual(fallback);
    expect(readSidebar('{}')).toEqual(fallback);
    expect(readSidebar('{"collapsed":"yes","width":"wide"}')).toEqual(fallback);
    expect(readSidebar('{"collapsed":true}')).toEqual({ collapsed: true, width: 248 });
    expect(readSidebar('{"width":300}')).toEqual({ collapsed: false, width: 300 });
  });
});
