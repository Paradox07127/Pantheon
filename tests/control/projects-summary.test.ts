import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { Approval, Principal, Project, Session, Workspace } from '@pantheon/domain';
import { awaitWorkspaceReady, eventually, user } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

it('summarizes two projects and limits a planner to its own project', async () => {
  const f = await workbenchFixture();
  const first = await f.create('Run the first session'),
    second = await f.create('Run the second session'),
    waiting = await f.create('Wait for permission'),
    ready = await f.create('Prepare a change'),
    failed = await f.create('Fail the session');
  const otherProject = f.store.insert<Project>('projects', {
    ...f.project,
    id: 'other-project',
    name: 'Other project',
  });
  const otherWaiting = await f.call<Session>('session.create', {
    project_id: otherProject.id,
    runtime: f.adapter.name,
    input: 'Wait for the other project permission',
  });
  const sessions = [first, second, waiting, ready, failed, otherWaiting];
  for (const session of sessions) await awaitWorkspaceReady(f.control, session.workspace_id!);
  await eventually(
    () =>
      sessions.every(
        (session) =>
          f.turns(session.id).every((turn) => turn.state === 'completed') &&
          f.store.must<Session>('sessions', session.id).state === 'open',
      ),
    () => f.control.tick(),
  );
  for (const [session, state] of [
    [first, 'running'],
    [second, 'running'],
    [failed, 'closed'],
  ] as const) {
    const current = f.store.must<Session>('sessions', session.id);
    f.store.update<Session>('sessions', { ...current, state }, current.revision);
  }
  for (const session of [waiting, otherWaiting])
    f.store.insert<Approval>('approvals', {
      id: `approval-${session.id}`,
      revision: 1,
      project_id: session.project_id,
      session_id: session.id,
      kind: 'permission',
      input_hash: 'permission-input',
      decider: 'user',
      state: 'pending',
      created_at: f.store.now(),
    });
  const workspace = f.store.must<Workspace>('workspaces', ready.workspace_id!);
  writeFileSync(path.join(workspace.path, 'answer.txt'), 'ready to merge\n');
  git(workspace.path, 'add', 'answer.txt');
  git(workspace.path, 'commit', '--quiet', '-m', 'Add the answer');
  const lastActivity = f.store.now() + 1000;
  f.store.db
    .prepare('UPDATE events SET created_at=? WHERE aggregate_id=?')
    .run(lastActivity, first.id);

  await f.control.prefetchWorktreeReads(user);
  const cursor = f.store.cursor();
  const { projects } = f.control.projectsSummary(user);
  expect(projects).toHaveLength(2);
  expect(projects.find((project) => project.project_id === f.project.id)).toMatchObject({
    project_id: f.project.id,
    name: f.project.name,
    counts: { running: 2, waiting: 1, ready: 1, failed: 1 },
    needs_you: 2,
    last_activity_at: new Date(lastActivity).toISOString(),
  });
  expect(projects.find((project) => project.project_id === otherProject.id)).toMatchObject({
    project_id: otherProject.id,
    name: otherProject.name,
    counts: { running: 0, waiting: 1, ready: 0, failed: 0 },
    needs_you: 1,
  });
  expect(f.store.cursor()).toBe(cursor);

  const plannerSession = f.store.insert<Session>('sessions', {
    id: 'planner-session',
    revision: 1,
    project_id: f.project.id,
    runtime: f.adapter.name,
    state: 'open',
    turn_count: 0,
    project_setup: true,
  });
  const planner: Principal = {
    id: `session:${plannerSession.id}`,
    role: 'planner',
    project_id: f.project.id,
    session_id: plannerSession.id,
    expires_at: f.store.now() + 60000,
  };
  const { waiting: _waiting, ...own } = projects.find(
    (project) => project.project_id === f.project.id,
  )!;
  expect(f.control.projectsSummary(planner).projects).toEqual([{ ...own, needs_you: 0 }]);
});
