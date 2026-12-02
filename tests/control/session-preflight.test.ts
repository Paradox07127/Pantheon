import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { hash, type Project, type Session } from '@pantheon/domain';
import { eventually, insideSandbox, user, waitOutStatusReuse } from '../helpers.js';
import { git, workbenchFixture, idleSession } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

function commit(repository: string, name: string, contents: string) {
  writeFileSync(path.join(repository, name), contents);
  git(repository, 'add', '--', name);
  git(repository, 'commit', '--quiet', '-m', `Update ${name}`);
  return git(repository, 'rev-parse', 'HEAD');
}

async function setGate(f: Fixture) {
  await f.call<Project>(
    'project.gate.set',
    {
      project_id: f.project.id,
      root: f.source,
      commands: [
        { name: 'First check', argv: [process.execPath, '-e', 'process.exit(0)'] },
        { name: 'Second check', argv: [process.execPath, '-e', 'process.exit(0)'] },
      ],
    },
    f.store.must<Project>('projects', f.project.id).revision,
  );
}

function gateChecked(
  f: Fixture,
  session: Session,
  head: string,
  results: { exit_code: number | null; timed_out: boolean }[],
) {
  f.store.event('session.gate_checked', session, session.project_id, {
    workspace_id: session.workspace_id,
    commit: head,
    check_spec_hash: hash(
      Object.values(f.store.must<Project>('projects', f.project.id).gates ?? {})[0],
    ),
    results: results.map((result, index) => ({
      name: index === 0 ? 'First check' : 'Second check',
      argv: [process.execPath, '-e', 'process.exit(0)'],
      duration_ms: 5,
      output: '',
      ...result,
    })),
  });
}

it('blocks a session with no new commits', async () => {
  const f = await workbenchFixture();
  const { session } = await idleSession(f);
  expect(await f.control.sessionPreflight(user, session.id)).toEqual({
    target_branch: 'main',
    source_root: f.source,
    commit_count: 0,
    files_changed: 0,
    worktree_clean: true,
    source_clean: true,
    conflicts: { state: 'none' },
    gate: { configured_total: 0, last: 'none' },
    can_merge: false,
    blocked_reason: 'no_changes',
  });
});

it('lets a session the user opened merge its uncommitted worktree changes and counts the files its merge commits', async () => {
  const f = await workbenchFixture();
  const { session, workspace } = await idleSession(f);
  commit(workspace.path, 'answer.txt', 'committed\n');
  writeFileSync(path.join(workspace.path, 'untracked.txt'), 'uncommitted\n');
  const preflight = await f.control.sessionPreflight(user, session.id);
  expect(preflight).toMatchObject({
    commit_count: 1,
    files_changed: 2,
    worktree_clean: false,
    source_clean: true,
    can_merge: true,
  });
  expect(preflight).not.toHaveProperty('blocked_reason');
});

it('blocks edited tracked files in the source folder but not untracked ones', async () => {
  const f = await workbenchFixture();
  const { session, workspace } = await idleSession(f);
  commit(workspace.path, 'answer.txt', 'committed\n');
  writeFileSync(path.join(f.source, 'source-only.txt'), 'untracked source file\n');
  expect(await f.control.sessionPreflight(user, session.id)).toMatchObject({
    source_clean: true,
    can_merge: true,
  });
  writeFileSync(path.join(f.source, 'answer.txt'), 'edited in the source folder\n');
  waitOutStatusReuse();
  expect(await f.control.sessionPreflight(user, session.id)).toMatchObject({
    target_branch: 'main',
    source_root: f.source,
    worktree_clean: true,
    source_clean: false,
    can_merge: false,
    blocked_reason: 'source_dirty',
  });
});

it('previews a clean session with a passed gate without changing repositories or session state', async () => {
  const f = await workbenchFixture();
  git(f.source, 'checkout', '--quiet', '-b', 'destination');
  const { session, workspace } = await idleSession(f);
  await setGate(f);
  const first = commit(workspace.path, 'answer.txt', 'first\n');
  gateChecked(f, session, first, [{ exit_code: 1, timed_out: false }]);
  commit(workspace.path, 'answer.txt', 'second\n');
  const head = commit(workspace.path, 'new.txt', 'third\n');
  gateChecked(f, session, head, [
    { exit_code: 0, timed_out: false },
    { exit_code: 0, timed_out: false },
  ]);
  // A newer event from a different session must not replace this session's result.
  f.store.event('session.gate_checked', { id: 'other-session', revision: 1 }, f.project.id, {
    commit: head,
    results: [{ exit_code: 1, timed_out: false }],
  });
  const sourceHead = git(f.source, 'rev-parse', 'HEAD'),
    cursor = f.store.cursor(),
    pending = f.store.pending();
  expect(await f.control.sessionPreflight(user, session.id)).toEqual({
    target_branch: 'destination',
    source_root: f.source,
    commit_count: 3,
    files_changed: 2,
    worktree_clean: true,
    source_clean: true,
    conflicts: { state: 'none' },
    gate: { configured_total: 2, last: 'passed' },
    can_merge: true,
  });
  expect(git(workspace.path, 'rev-parse', 'HEAD')).toBe(head);
  expect(git(f.source, 'rev-parse', 'HEAD')).toBe(sourceHead);
  expect(f.store.must<Session>('sessions', session.id)).toEqual(session);
  expect(f.store.cursor()).toBe(cursor);
  expect(f.store.pending()).toEqual(pending);
});

it.skipIf(insideSandbox)(
  'reports a passed gate as stale once its commands change on the same head',
  async () => {
    const f = await workbenchFixture();
    const { session, workspace } = await idleSession(f);
    await setGate(f);
    commit(workspace.path, 'answer.txt', 'checked\n');
    await f.call('session.gates.run', { session_id: session.id }, session.revision);
    await eventually(
      () => !f.control.sessionGates(user, session.id).running,
      () => f.control.tick(),
      10000,
    );
    expect((await f.control.sessionPreflight(user, session.id)).gate.last).toBe('passed');
    expect(f.list().find((listed) => listed.id === session.id)?.gate?.state).toBe('passed');

    await f.call<Project>(
      'project.gate.set',
      {
        project_id: f.project.id,
        root: f.source,
        commands: [
          { name: 'First check', argv: [process.execPath, '-e', 'process.exit(0)'] },
          { name: 'Replaced check', argv: [process.execPath, '-e', 'process.exit(1)'] },
        ],
      },
      f.store.must<Project>('projects', f.project.id).revision,
    );
    expect((await f.control.sessionPreflight(user, session.id)).gate.last).toBe('stale');
    expect(f.list().find((listed) => listed.id === session.id)?.gate?.state).toBe('stale');
  },
);

it('previews conflicting commits without changing either checkout or merge eligibility', async () => {
  const f = await workbenchFixture();
  const { session, workspace } = await idleSession(f);
  const head = commit(workspace.path, 'answer.txt', 'session change\n');
  const target = commit(f.source, 'answer.txt', 'target change\n');
  const cursor = f.store.cursor();
  expect(await f.control.sessionPreflight(user, session.id)).toMatchObject({
    conflicts: { state: 'conflicts', files: ['answer.txt'] },
    can_merge: true,
  });
  expect(git(workspace.path, 'rev-parse', 'HEAD')).toBe(head);
  expect(git(f.source, 'rev-parse', 'HEAD')).toBe(target);
  expect(git(workspace.path, 'status', '--porcelain')).toBe('');
  expect(git(f.source, 'status', '--porcelain')).toBe('');
  expect(f.store.cursor()).toBe(cursor);
});
