import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { Session, SessionTurn, Workspace } from '@pantheon/domain';
import { eventually, settle } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;
const current = (f: Fixture, session: Session) => f.store.must<Session>('sessions', session.id);
const workspace = (f: Fixture, session: Session) =>
  f.store.must<Workspace>('workspaces', session.workspace_id!);
const checkpoint = (session: Session, turn: SessionTurn) =>
  `refs/pantheon/checkpoints/${session.workspace_id}/${session.id}/${turn.id}`;

async function send(f: Fixture, session: Session, input: string) {
  f.call('session.send', { session_id: session.id, input }, current(f, session).revision);
  await settle(f, session);
  return f.turns(session.id).at(-1)!;
}

const fork = (f: Fixture, session: Session, before_turn_id?: string, extras = {}) =>
  f.call<Session>('session.fork', {
    session_id: session.id,
    before_turn_id,
    input: 'Try another export',
    ...extras,
  });

it('forks checkpoint files, index and HEAD while leaving a running source and its turns unchanged', async () => {
  const f = await workbenchFixture();
  const source = await f.create('Start the export');
  await settle(f, source);
  const work = workspace(f, source).path;
  writeFileSync(path.join(work, 'answer.txt'), 'committed\n');
  git(work, 'commit', '--quiet', '-am', 'Export started');
  const head = git(work, 'rev-parse', 'HEAD');
  writeFileSync(path.join(work, 'answer.txt'), 'checkpoint\n');
  writeFileSync(path.join(work, 'notes.txt'), 'checkpoint notes\n');
  git(work, 'add', 'answer.txt');
  const second = await send(f, source, 'Add a header');
  writeFileSync(path.join(work, 'answer.txt'), 'later\n');
  rmSync(path.join(work, 'notes.txt'));
  git(work, 'commit', '--quiet', '-am', 'Header added');
  f.call(
    'session.send',
    { session_id: source.id, input: 'fixture-script\n[{"hang":true}]' },
    current(f, source).revision,
  );
  await eventually(
    () => f.turns(source.id).at(-1)?.state === 'running',
    () => f.control.tick(),
  );
  const sourceBefore = current(f, source);
  const turnsBefore = f.turns(source.id);
  const status = git(work, 'status', '--porcelain');
  const sourceHead = git(work, 'rev-parse', 'HEAD');
  const branch = await fork(f, source, second.id);
  await settle(f, branch);
  const branched = workspace(f, branch).path;
  expect(readFileSync(path.join(branched, 'answer.txt'), 'utf8')).toBe('checkpoint\n');
  expect(readFileSync(path.join(branched, 'notes.txt'), 'utf8')).toBe('checkpoint notes\n');
  expect(git(branched, 'rev-parse', 'HEAD')).toBe(head);
  expect(git(branched, 'diff', '--cached', '--name-only')).toBe('');
  expect(() => git(branched, 'symbolic-ref', '-q', 'HEAD')).toThrow();
  expect(current(f, source)).toEqual(sourceBefore);
  expect(f.turns(source.id)).toEqual(turnsBefore);
  expect(git(work, 'status', '--porcelain')).toBe(status);
  expect(git(work, 'rev-parse', 'HEAD')).toBe(sourceHead);
});

it("freezes current uncommitted and untracked files without the source worktree's ignored files, copies the project dependencies and leaves the source index alone", async () => {
  const f = await workbenchFixture();
  const source = await f.create('Start the export');
  await settle(f, source);
  const work = workspace(f, source).path;
  writeFileSync(path.join(work, '.gitignore'), '*.log\nnode_modules/\n');
  writeFileSync(path.join(f.source, '.gitignore'), 'node_modules/\n');
  mkdirSync(path.join(f.source, 'node_modules'));
  writeFileSync(path.join(f.source, 'node_modules', 'ignored.txt'), 'ignored dependency\n');
  writeFileSync(path.join(work, 'answer.txt'), 'staged\n');
  git(work, 'add', '-A');
  writeFileSync(path.join(work, 'answer.txt'), 'unstaged\n');
  writeFileSync(path.join(work, 'notes.txt'), 'untracked\n');
  writeFileSync(path.join(work, 'debug.log'), 'ignored\n');
  await send(f, source, 'Keep the entire record');
  const head = git(work, 'rev-parse', 'HEAD');
  const staged = git(work, 'diff', '--cached');
  const branch = await fork(f, source);
  writeFileSync(path.join(work, 'answer.txt'), 'changed after fork\n');
  await settle(f, branch);
  const branched = workspace(f, branch).path;
  expect(readFileSync(path.join(branched, 'answer.txt'), 'utf8')).toBe('unstaged\n');
  expect(readFileSync(path.join(branched, 'notes.txt'), 'utf8')).toBe('untracked\n');
  expect(existsSync(path.join(branched, 'debug.log'))).toBe(false);
  expect(readFileSync(path.join(branched, 'node_modules', 'ignored.txt'), 'utf8')).toBe(
    'ignored dependency\n',
  );
  expect(git(branched, 'rev-parse', 'HEAD')).toBe(head);
  expect(git(work, 'diff', '--cached')).toBe(staged);
  expect(f.turns(branch.id)[0]!.handoff).toContain('Keep the entire record');
});

it('forks a running source from the end of its last completed turn and leaves the running turn going', async () => {
  const f = await workbenchFixture();
  const source = await f.create('Start the export');
  await settle(f, source);
  const work = workspace(f, source).path;
  await send(f, source, 'Add a header');
  writeFileSync(path.join(work, 'answer.txt'), 'after the header\n');
  f.call(
    'session.send',
    { session_id: source.id, input: 'fixture-script\n[{"hang":true}]' },
    current(f, source).revision,
  );
  await eventually(
    () => f.turns(source.id).at(-1)?.state === 'running',
    () => f.control.tick(),
  );
  const running = f.turns(source.id).at(-1)!;
  writeFileSync(path.join(work, 'answer.txt'), 'while running\n');
  const turnsBefore = f.turns(source.id);
  const branch = await fork(f, source);
  await settle(f, branch);
  expect(readFileSync(path.join(workspace(f, branch).path, 'answer.txt'), 'utf8')).toBe(
    'after the header\n',
  );
  expect(current(f, branch).forked_from).toEqual({
    session_id: source.id,
    before_turn_id: running.id,
  });
  const handoff = f.turns(branch.id)[0]!.handoff;
  expect(handoff).toContain('Add a header');
  expect(handoff).not.toContain('fixture-script');
  expect(current(f, source).state).toBe('running');
  expect(f.turns(source.id)).toEqual(turnsBefore);
});

it('refuses sessions without a git worktree, foreign turns, missing checkpoints and non-user callers', async () => {
  const f = await workbenchFixture();
  const source = await f.create();
  const other = await f.create();
  await settle(f, source);
  await settle(f, other);
  await expect(fork(f, source, f.turns(other.id)[0]!.id)).rejects.toThrow(
    expect.objectContaining({ code: 'invalid_state', message: 'Turn has no checkpoint' }),
  );
  const turn = f.turns(source.id)[0]!;
  git(f.source, 'update-ref', '-d', checkpoint(source, turn));
  await expect(fork(f, source, turn.id)).rejects.toThrow(
    expect.objectContaining({ code: 'invalid_state', message: 'Turn has no checkpoint' }),
  );
  expect(() =>
    f.call('session.fork', { session_id: source.id, input: 'Try again' }, null, {
      id: 'writer',
      role: 'writer',
      project_id: f.project.id,
      session_id: source.id,
      expires_at: f.store.now() + 60_000,
    }),
  ).toThrow(expect.objectContaining({ code: 'permission_denied' }));
  const before = current(f, source);
  f.store.update('sessions', { ...before, workspace_id: undefined }, before.revision);
  expect(() => fork(f, source)).toThrow(
    expect.objectContaining({
      code: 'invalid_state',
      message: 'Only a git worktree session can be forked',
    }),
  );
  f.store.update(
    'sessions',
    { ...current(f, source), workspace_id: source.workspace_id },
    current(f, source).revision,
  );
  const w = workspace(f, source);
  f.store.update('workspaces', { ...w, kind: 'in_place' }, w.revision);
  expect(() => fork(f, source)).toThrow(
    expect.objectContaining({
      code: 'invalid_state',
      message: 'Only a git worktree session can be forked',
    }),
  );
});
