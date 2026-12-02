import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { DomainError, type Session, type Workspace } from '@pantheon/domain';
import type { ControlContext } from '../../packages/control/dist/context.js';
import { eventually } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

const contextOf = (f: Fixture) => (f.control as unknown as { ctx: ControlContext }).ctx;
const current = (f: Fixture, sessionId: string) => f.store.must<Session>('sessions', sessionId);
const events = (f: Fixture, kind: string, aggregateId?: string) =>
  f.store
    .events(0, undefined, 10000)
    .filter(
      (event) =>
        event.kind === kind && (aggregateId === undefined || event.aggregate_id === aggregateId),
    );

/** Everything a write to the folder or its repository would change. */
const folderState = (folder: string) => ({
  entries: readdirSync(folder, { recursive: true }).map(String).sort(),
  head: git(folder, 'rev-parse', 'HEAD'),
  refs: git(folder, 'for-each-ref'),
  worktrees: git(folder, 'worktree', 'list', '--porcelain'),
});

function refusal(run: () => unknown): DomainError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    return error as DomainError;
  }
  throw new Error('Expected a refusal');
}

/** The row an adoption leaves for the user's folder. */
function inPlaceWorkspace(f: Fixture, folder = f.source, extra: Partial<Workspace> = {}) {
  const resolved = realpathSync(folder);
  return f.store.insert<Workspace>('workspaces', {
    id: randomUUID(),
    revision: 1,
    project_id: f.project.id,
    kind: 'in_place',
    path: resolved,
    source: resolved,
    owner: 'none',
    ownership_epoch: 0,
    ...extra,
  });
}

/** A session that continues the user's native session in the workspace, as an adoption opens it. */
function inPlaceSession(f: Fixture, workspace: Workspace, extra: Partial<Session> = {}) {
  return f.store.insert<Session>('sessions', {
    id: randomUUID(),
    revision: 1,
    project_id: f.project.id,
    runtime: f.adapter.name,
    device_id: 'local',
    native_id: randomUUID(),
    state: 'open',
    turn_count: 0,
    workspace_id: workspace.id,
    permission_mode: 'ask',
    ...extra,
  });
}

async function send(f: Fixture, session: Session, input = 'Continue') {
  f.call('session.send', { session_id: session.id, input }, current(f, session.id).revision);
  await eventually(
    () =>
      current(f, session.id).state === 'open' &&
      f.turns(session.id).every((turn) => !['queued', 'running'].includes(turn.state)),
    () => f.control.tick(),
  );
  return f.turns(session.id).at(-1)!;
}

it('writes no checkpoint ref into the user folder before a turn', async () => {
  const f = await workbenchFixture({ adoptable: true });
  // A detached HEAD is where a worktree session's checkpoint would be written.
  git(f.source, 'checkout', '--quiet', '--detach');
  const session = inPlaceSession(f, inPlaceWorkspace(f));
  const turn = await send(f, session);
  expect(turn.state).toBe('completed');
  expect(git(f.source, 'for-each-ref', 'refs/pantheon/')).toBe('');
  expect(events(f, 'session.checkpoint_failed', session.id)).toEqual([]);
});

it('refuses to roll back a session in the user folder and keeps its native session', async () => {
  const f = await workbenchFixture({ adoptable: true });
  git(f.source, 'checkout', '--quiet', '--detach');
  const session = inPlaceSession(f, inPlaceWorkspace(f));
  const turn = await send(f, session);
  expect(turn.state).toBe('completed');
  writeFileSync(path.join(f.source, 'after.txt'), 'kept\n');
  const before = folderState(f.source);
  const refused = refusal(() =>
    f.call(
      'session.rollback',
      { session_id: session.id, turn_id: turn.id },
      current(f, session.id).revision,
    ),
  );
  expect(refused.code).toBe('invalid_state');
  expect(folderState(f.source)).toEqual(before);
  expect(current(f, session.id).native_id).toBe(session.native_id);
});

it('deletes a session in the user folder without removing the folder', async () => {
  const f = await workbenchFixture({ adoptable: true });
  // Inside the managed root, so only the workspace kind keeps the removal away.
  const folder = path.join(f.root, 'managed', 'user-folder');
  mkdirSync(folder);
  git(folder, 'init', '--quiet', '--initial-branch=main');
  // The commit would start background maintenance, whose lock file comes and goes.
  git(folder, 'config', 'maintenance.auto', 'false');
  writeFileSync(path.join(folder, 'notes.txt'), 'mine\n');
  git(folder, 'add', '.');
  git(folder, 'commit', '--quiet', '-m', 'User files');
  const workspace = inPlaceWorkspace(f, folder);
  const session = inPlaceSession(f, workspace);
  const before = folderState(folder);
  f.call('session.delete', { session_id: session.id }, session.revision);
  await eventually(
    () => !f.store.pending().some((job) => job.kind === 'workspace.remove'),
    () => f.control.tick(),
  );
  expect(existsSync(folder)).toBe(true);
  expect(folderState(folder)).toEqual(before);
  expect(f.store.must<Workspace>('workspaces', workspace.id).removed_at).toBeUndefined();
  expect(events(f, 'workspace.removed', workspace.id)).toEqual([]);
});

it('leaves the user folder and its sessions alone when provisioning reaches its row', async () => {
  const f = await workbenchFixture({ adoptable: true });
  const ctx = contextOf(f);
  const workspace = inPlaceWorkspace(f, f.source, {
    provisioning: { state: 'queued', base_ref: 'HEAD' },
  });
  const session = inPlaceSession(f, workspace);
  const before = folderState(f.source);
  f.store.enqueue('workspace.provision', { workspace_id: workspace.id });
  await f.control.tick();
  await Promise.all([...ctx.completions]);
  expect(f.store.pending().some((job) => job.kind === 'workspace.provision')).toBe(false);
  expect(f.store.must<Workspace>('workspaces', workspace.id).revision).toBe(workspace.revision);
  expect(current(f, session.id).state).toBe('open');
  expect(folderState(f.source)).toEqual(before);
});
