import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { Principal, Project, Session, Workspace } from '@pantheon/domain';
import type { ProjectPlanView } from '@pantheon/protocol';
import { awaitWorkspaceReady, eventually, settle, user, waitOutStatusReuse } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

const principalOf = (f: Fixture, sessionId: string, role: Principal['role']): Principal => ({
  id: `session:${sessionId}`,
  role,
  project_id: f.project.id,
  session_id: sessionId,
  expires_at: f.store.now() + 60000,
});

async function planFixture() {
  const f = await workbenchFixture();
  const conductor = await f.call<Promise<Session>>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    input: 'Ship the export',
    purpose: 'conductor',
  });
  await settle(f, conductor);
  const row = (sessionId: string) => f.store.must<Session>('sessions', sessionId);
  const patch = (sessionId: string, change: Partial<Session>) =>
    f.store.update('sessions', { ...row(sessionId), ...change }, row(sessionId).revision);
  const commit = (sessionId: string, file: string) => {
    const workspace = f.store.must<Workspace>('workspaces', row(sessionId).workspace_id!);
    writeFileSync(path.join(workspace.path, file), `${file}\n`);
    git(workspace.path, 'add', file);
    git(workspace.path, 'commit', '--quiet', '-m', file);
  };
  /** A worktree session the main agent spawned, or the user opened, settled and idle. */
  const worker = async (title: string, options: { commit?: boolean; own?: boolean } = {}) => {
    const session = await f.create(title);
    await awaitWorkspaceReady(f.control, session.workspace_id!);
    await eventually(
      () =>
        f.turns(session.id).every((turn) => turn.state === 'completed') &&
        row(session.id).state === 'open',
      () => f.control.tick(),
    );
    if (!options.own) patch(session.id, { spawned_by: { session_id: conductor.id } });
    if (options.commit) commit(session.id, `${title.replaceAll(' ', '-')}.txt`);
    return row(session.id);
  };
  const write = (items: Record<string, unknown>[]) =>
    f.call(
      'conductor.plan_set',
      { milestones: [], items },
      null,
      principalOf(f, conductor.id, 'conductor'),
    );

  const view = async (principal: Principal = user): Promise<ProjectPlanView> => {
    waitOutStatusReuse();
    await f.prefetch();
    return f.control.projectPlan(principal, f.project.id);
  };

  return {
    f,
    conductor,
    row,
    patch,
    commit,
    worker,
    write,
    view,
  };
}

const item = (sessionIds: string[], extra: Record<string, unknown> = {}) => ({
  id: 'parser',
  title: 'Parse the export format',
  ...(sessionIds.length ? { session_ids: sessionIds } : {}),
  ...extra,
});

it('lists the change rows no item names, the sessions the user opened among them', async () => {
  const h = await planFixture();
  const planned = await h.worker('Write the parser', { commit: true });
  const own = await h.worker('Fix the readme', { commit: true, own: true });
  await h.write([item([planned.id])]);

  const ids = (await h.view()).unplanned.map((row) => row.id);

  expect(ids).toContain(`session:${own.id}`);
  expect(ids).not.toContain(`session:${planned.id}`);
});

it('reads no plan before a main agent writes one, with every change row unplanned', async () => {
  const h = await planFixture();
  const own = await h.worker('Fix the readme', { commit: true, own: true });

  const read = await h.view();

  expect(read.plan).toBeNull();
  expect(read.unplanned.map((row) => row.id)).toContain(`session:${own.id}`);
});

it('refuses a principal of another project', async () => {
  const h = await planFixture();
  await h.write([item([])]);
  const otherRoot = path.join(h.f.root, 'other');
  mkdirSync(otherRoot);
  const other = await h.f.call<Promise<Project>>('project.open', {
    name: 'Other',
    roots: [otherRoot],
  });

  expect(() =>
    h.f.control.projectPlan(principalOf(h.f, h.conductor.id, 'conductor'), other.id),
  ).toThrow(expect.objectContaining({ code: 'permission_denied' }));
  const principal = principalOf(h.f, h.conductor.id, 'conductor');
  for (const query of [
    () => h.f.control.projectPlanHistory(principal, other.id),
    () => h.f.control.projectLandingsRead(principal, { project_id: other.id }),
    () => h.f.control.projectLandingsCompare(principal, other.id, 'proposal', 1),
  ])
    expect(query).toThrow(expect.objectContaining({ code: 'permission_denied' }));
});
