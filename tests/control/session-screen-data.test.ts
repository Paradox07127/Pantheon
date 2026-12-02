import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { Project, Session, Workspace } from '@pantheon/domain';
import { awaitWorkspaceReady, eventually } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;
async function settle(f: Fixture, session: Session) {
  await awaitWorkspaceReady(f.control, session.workspace_id!);
  await eventually(
    () => f.store.must<Session>('sessions', session.id).state === 'open',
    () => f.control.tick(),
  );
}

it('creates an in-place session in the project folder without provisioning a worktree', async () => {
  const f = await workbenchFixture({ managedWorkspaces: false });
  const before = git(f.source, 'worktree', 'list', '--porcelain');
  const session = await f.call<Session>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    workspace: 'in_place',
    input: 'Work here',
  });
  await settle(f, session);
  expect(f.store.must<Workspace>('workspaces', session.workspace_id!)).toMatchObject({
    kind: 'in_place',
    path: f.source,
  });
  expect(f.store.must<Workspace>('workspaces', session.workspace_id!)).not.toHaveProperty(
    'provisioning',
  );
  expect(git(f.source, 'worktree', 'list', '--porcelain')).toBe(before);
  expect(f.turns(session.id)).toMatchObject([{ state: 'completed' }]);
  expect(f.start.mock.calls[0]![0]).toMatchObject({ cwd: f.source });
  const row = f.list()[0]!;
  expect(row).not.toHaveProperty('branch');
  expect(row).not.toHaveProperty('ahead');
  expect(row).not.toHaveProperty('behind');
});

it('starts worktrees at the selected branch or the current head of the selected session', async () => {
  const f = await workbenchFixture();
  git(f.source, 'branch', 'feature');
  const base = git(f.source, 'rev-parse', 'feature');
  writeFileSync(path.join(f.source, 'answer.txt'), 'main moved\n');
  git(f.source, 'commit', '--quiet', '-am', 'Move main');
  const create = (from: object) =>
    f.call<Promise<Session>>('session.create', {
      project_id: f.project.id,
      runtime: f.adapter.name,
      input: 'Work from this',
      from,
    });
  const first = await create({ branch: 'feature' });
  await settle(f, first);
  const work = f.store.must<Workspace>('workspaces', first.workspace_id!).path;
  expect(git(work, 'rev-parse', 'HEAD')).toBe(base);
  writeFileSync(path.join(work, 'answer.txt'), 'session moved\n');
  git(work, 'commit', '--quiet', '-am', 'Move session');
  const second = await create({ session_id: first.id });
  await settle(f, second);
  expect(
    git(f.store.must<Workspace>('workspaces', second.workspace_id!).path, 'rev-parse', 'HEAD'),
  ).toBe(git(work, 'rev-parse', 'HEAD'));
});

it('refuses a reference or start point from another project', async () => {
  const f = await workbenchFixture();
  const target = await f.create();
  await settle(f, target);
  const root = path.join(f.root, 'other');
  mkdirSync(root);
  const other = await f.call<Project>('project.open', { name: 'Other', roots: [root] });
  const foreign = f.store.insert<Session>('sessions', {
    ...target,
    id: 'foreign-session',
    project_id: other.id,
  });
  const refs = [{ kind: 'session', id: foreign.id }];
  expect(() =>
    f.call(
      'session.send',
      { session_id: target.id, input: 'Use it', refs },
      f.store.must<Session>('sessions', target.id).revision,
    ),
  ).toThrow(expect.objectContaining({ code: 'invalid_input' }));
  expect(() =>
    f.call('session.create', {
      project_id: f.project.id,
      runtime: f.adapter.name,
      input: 'Use it',
      refs,
    }),
  ).toThrow(expect.objectContaining({ code: 'invalid_input' }));
  expect(() =>
    f.call('session.create', {
      project_id: f.project.id,
      runtime: f.adapter.name,
      input: 'Start there',
      from: { session_id: foreign.id },
    }),
  ).toThrow(expect.objectContaining({ code: 'invalid_input' }));
});
