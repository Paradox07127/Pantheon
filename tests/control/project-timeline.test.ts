import { expect, it, vi } from 'vitest';
import type { Approval, Entity, Session, SessionTurn, Workspace } from '@pantheon/domain';
import { user } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

const base = Date.parse('2026-01-01T12:00:00Z');
const iso = (seconds: number) => new Date(base + seconds * 1000).toISOString();

async function timelineFixture() {
  const f = await workbenchFixture();
  const now = vi.spyOn(f.store, 'now').mockReturnValue(base);
  const record = (
    seconds: number,
    kind: string,
    entity: Entity & { project_id: string },
    payload: unknown = {},
  ) => {
    now.mockReturnValue(base + seconds * 1000);
    return f.store.event(kind, entity, entity.project_id, payload);
  };
  const session = (id: string, seconds = 0, projectId = f.project.id) => {
    const workspace = f.store.insert<Workspace>('workspaces', {
      id: `${id}-workspace`,
      revision: 1,
      project_id: projectId,
      kind: 'linked_worktree',
      path: `${f.root}/${id}`,
      owner: 'none',
      ownership_epoch: 0,
      provisioning: { state: 'queued', base_ref: 'HEAD' },
    });
    const session = f.store.insert<Session>('sessions', {
      id,
      revision: 1,
      project_id: projectId,
      workspace_id: workspace.id,
      runtime: f.adapter.name,
      title: `Session ${id}`,
      state: 'open',
      turn_count: 0,
    });
    record(seconds, 'workspace.registered', workspace, workspace);
    record(seconds, 'session.opened', session, session);
    return { session, workspace };
  };
  const turn = (session: Session, id: string) =>
    f.store.insert<SessionTurn>('session_turns', {
      id,
      revision: 1,
      project_id: session.project_id,
      session_id: session.id,
      input: 'Check the project',
      kind: 'send',
      delivery: 'delivered',
      state: 'completed',
    });
  const approval = (session: Session, id: string): Approval => ({
    id,
    revision: 1,
    project_id: session.project_id,
    session_id: session.id,
    kind: 'permission',
    input_hash: id,
    decider: 'user',
    state: 'pending',
    created_at: base,
  });
  return { ...f, now, record, session, turn, approval };
}

it('replays provisioning, two turns, a permission wait, idle time and a merge', async () => {
  const f = await timelineFixture();
  const { session, workspace } = f.session('first');
  const first = f.turn(session, 'first-turn'),
    second = f.turn(session, 'second-turn'),
    permission = f.approval(session, 'permission');
  f.record(1, 'workspace.provisioning', workspace, { state: 'running' });
  f.record(2, 'workspace.ready', workspace);
  f.record(3, 'turn.running', first);
  f.record(5, 'turn.completed', first);
  f.record(8, 'turn.running', second);
  f.record(9, 'approval.requested', permission, permission);
  f.record(10, 'approval.approved', permission, { ...permission, state: 'approved' });
  f.record(11, 'approval.resolved', permission, { ...permission, state: 'approved' });
  f.record(12, 'turn.completed', second);
  f.record(15, 'session.merge_started', session);
  f.record(16, 'session.gate_started', session);
  f.record(20, 'session.merged', session);
  f.record(21, 'workspace.removed', workspace);
  f.record(22, 'session.archived', session);
  f.now.mockReturnValue(base + 30_000);
  const cursor = f.store.cursor();

  expect(f.control.projectTimeline(user, f.project.id, iso(0))).toEqual({
    from: iso(0),
    to: iso(30),
    sessions: [
      {
        session_id: session.id,
        title: session.title,
        runtime: session.runtime,
        intervals: [
          { state: 'starting', from: iso(0), to: iso(2) },
          { state: 'idle', from: iso(2), to: iso(3) },
          { state: 'running', from: iso(3), to: iso(5) },
          { state: 'ready', from: iso(5), to: iso(8) },
          { state: 'running', from: iso(8), to: iso(9) },
          { state: 'waiting', from: iso(9), to: iso(10) },
          { state: 'running', from: iso(10), to: iso(12) },
          { state: 'ready', from: iso(12), to: iso(15) },
          { state: 'merging', from: iso(15), to: iso(20) },
          { state: 'merged', from: iso(20), to: iso(20) },
        ],
      },
    ],
  });
  expect(f.store.cursor()).toBe(cursor);
});

it('refuses access from another project principal', async () => {
  const f = await timelineFixture();
  expect(() =>
    f.control.projectTimeline(
      { id: 'other', role: 'planner', session_id: 'other', project_id: 'other-project' },
      f.project.id,
    ),
  ).toThrow(expect.objectContaining({ code: 'permission_denied' }));
});
