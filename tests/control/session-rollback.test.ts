import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { DomainError, type Session, type SessionTurn, type Workspace } from '@pantheon/domain';
import type { ControlContext } from '../../packages/control/dist/context.js';
import { releaseIdleConversation } from '../../packages/control/dist/session.js';
import { eventually, settle } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

const current = (f: Fixture, sessionId: string) => f.store.must<Session>('sessions', sessionId);
const worktree = (f: Fixture, session: Session) =>
  f.store.must<Workspace>('workspaces', session.workspace_id!).path;
const events = (f: Fixture, kind: string) =>
  f.store.events(0, undefined, 10000).filter((event) => event.kind === kind);

async function send(f: Fixture, session: Session, input: string) {
  f.call('session.send', { session_id: session.id, input }, current(f, session.id).revision);
  await settle(f, session);
  return f.turns(session.id).at(-1)!;
}

const rollback = (f: Fixture, session: Session, turnId: string) =>
  f.call<Session>(
    'session.rollback',
    { session_id: session.id, turn_id: turnId },
    current(f, session.id).revision,
  );

async function refusal(run: () => unknown): Promise<DomainError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    return error as DomainError;
  }
  throw new Error('Expected a refusal');
}

/** A rollback of an idle session runs at once and closes the idle process. */
async function rollbackWhenIdle(f: Fixture, session: Session, turnId: string) {
  const result = rollback(f, session, turnId);
  await eventually(
    () => events(f, 'session.process_closed').some((event) => event.aggregate_id === session.id),
    () => f.control.tick(),
  );
  return result;
}

const checkpointRef = (session: Session, turnId: string) =>
  `refs/pantheon/checkpoints/${session.workspace_id}/${session.id}/${turnId}`;

/** Two turns: the first commits files, the second deletes, writes and commits more. */
async function twoTurns() {
  const f = await workbenchFixture();
  const session = await f.create('Start the export');
  await settle(f, session);
  const work = worktree(f, session);
  writeFileSync(path.join(work, '.gitignore'), '*.log\n');
  writeFileSync(path.join(work, 'kept.txt'), 'kept\n');
  git(work, 'add', '-A');
  git(work, 'commit', '--quiet', '-m', 'Export started');
  writeFileSync(path.join(work, 'notes.txt'), 'notes\n');
  const head = git(work, 'rev-parse', 'HEAD');

  const second = await send(f, session, 'Add a header row');
  rmSync(path.join(work, 'kept.txt'));
  rmSync(path.join(work, 'notes.txt'));
  writeFileSync(path.join(work, 'answer.txt'), 'header\n');
  mkdirSync(path.join(work, 'build'));
  writeFileSync(path.join(work, 'build/out.txt'), 'out\n');
  writeFileSync(path.join(work, 'later.txt'), 'later\n');
  git(work, 'add', '-A');
  git(work, 'commit', '--quiet', '-m', 'Header added');
  writeFileSync(path.join(work, 'loose.txt'), 'loose\n');
  writeFileSync(path.join(work, 'debug.log'), 'ignored\n');
  return { f, session, work, head, second };
}

it('puts the worktree and its detached HEAD back to the state before the turn', async () => {
  const { f, session, work, head, second } = await twoTurns();

  await rollbackWhenIdle(f, session, second.id);

  const read = (name: string) => readFileSync(path.join(work, name), 'utf8');
  expect(read('answer.txt')).toBe('base\n');
  expect(read('kept.txt')).toBe('kept\n');
  expect(read('notes.txt')).toBe('notes\n');
  expect(read('debug.log')).toBe('ignored\n');
  for (const gone of ['later.txt', 'loose.txt', 'build'])
    expect(existsSync(path.join(work, gone))).toBe(false);
  expect(() => git(work, 'symbolic-ref', '-q', 'HEAD')).toThrow();
  expect(git(work, 'rev-parse', 'HEAD')).toBe(head);
  expect(git(work, 'diff', '--cached', '--name-only')).toBe('');
  expect(git(work, 'status', '--porcelain')).toBe('?? notes.txt');
  expect(
    events(f, 'session.rolled_back')
      .filter((event) => event.aggregate_id === session.id)
      .map((event) => event.payload),
  ).toEqual([{ turn_id: second.id, head }]);
});

/** The state a finished rollback to the second turn leaves, and a next turn in a fresh conversation. */
async function expectRolledBack(
  f: Fixture,
  session: Session,
  work: string,
  head: string,
  second: SessionTurn,
  oldNative: string | undefined,
) {
  const after = current(f, session.id);
  expect(after.rollback_pending).toBeUndefined();
  expect(after.native_id).toBeUndefined();
  expect(after.handoff_before_turn_id).toBe(second.id);
  expect(readFileSync(path.join(work, 'answer.txt'), 'utf8')).toBe('base\n');
  expect(existsSync(path.join(work, 'later.txt'))).toBe(false);
  expect(git(work, 'rev-parse', 'HEAD')).toBe(head);
  expect(f.store.must<SessionTurn>('session_turns', second.id).rolled_back).toBe(true);
  expect(
    events(f, 'session.rolled_back')
      .filter((event) => event.aggregate_id === session.id)
      .map((event) => event.payload),
  ).toEqual([{ turn_id: second.id, head }]);
  const next = await send(f, session, 'Add a footer row');
  expect(next.state).toBe('completed');
  expect(next.handoff).toContain('Start the export');
  expect(next.handoff).not.toContain('Add a header row');
  expect(current(f, session.id).native_id).not.toBe(oldNative);
}

/** Closes the idle native process the way a rollback does before it moves any file. */
async function releaseIdle(f: Fixture, session: Session) {
  const ctx = (f.control as unknown as { ctx: ControlContext }).ctx;
  releaseIdleConversation(ctx, current(f, session.id));
  await eventually(
    () => events(f, 'session.process_closed').some((event) => event.aggregate_id === session.id),
    () => f.control.tick(),
  );
}

it('finishes on restart a rollback that stopped right after its intent was written', async () => {
  const { f, session, work, head, second } = await twoTurns();
  const oldNative = current(f, session.id).native_id;
  const checkpoint = git(work, 'rev-parse', checkpointRef(session, second.id));
  await releaseIdle(f, session);
  const before = current(f, session.id);
  f.store.update(
    'sessions',
    { ...before, rollback_pending: { checkpoint, turn_id: second.id } },
    before.revision,
  );

  await f.restart();
  await expectRolledBack(f, session, work, head, second, oldNative);
});

it('keeps files that the ignore rules ignore now or ignored at the checkpoint', async () => {
  const { f, session, work, second } = await twoTurns();
  // The checkpoint ignored *.log; now local-secrets/ is ignored instead.
  writeFileSync(path.join(work, '.gitignore'), 'local-secrets/\n');
  mkdirSync(path.join(work, 'local-secrets'));
  writeFileSync(path.join(work, 'local-secrets/token.txt'), 'TOKEN=secret\n');

  await rollbackWhenIdle(f, session, second.id);

  const read = (name: string) => readFileSync(path.join(work, name), 'utf8');
  expect(read('.gitignore')).toBe('*.log\n');
  expect(read('local-secrets/token.txt')).toBe('TOKEN=secret\n');
  expect(read('debug.log')).toBe('ignored\n');
  for (const gone of ['later.txt', 'loose.txt', 'build'])
    expect(existsSync(path.join(work, gone))).toBe(false);
});

it('neither captures nor deletes files that the global git ignore rules ignore', async () => {
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  const home = mkdtempSync(path.join(os.tmpdir(), 'pantheon-rollback-home-'));
  try {
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = home;
    mkdirSync(path.join(home, 'git'));
    writeFileSync(path.join(home, 'git/ignore'), '.env\n');
    const f = await workbenchFixture();
    const session = await f.create('Start the export');
    await settle(f, session);
    const work = worktree(f, session);
    const first = await send(f, session, 'Add a header row');
    writeFileSync(path.join(work, '.env'), 'TOKEN=secret\n');

    const second = await send(f, session, 'Add a footer row');

    const ref = checkpointRef(session, second.id);
    expect(git(work, 'ls-tree', '-r', '--name-only', ref).split('\n')).not.toContain('.env');
    await rollbackWhenIdle(f, session, first.id);
    expect(readFileSync(path.join(work, '.env'), 'utf8')).toBe('TOKEN=secret\n');
  } finally {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    rmSync(home, { recursive: true, force: true });
  }
});

it('refuses to roll back a worktree whose HEAD points at the source branch and leaves that branch alone', async () => {
  const { f, session, work, second } = await twoTurns();
  const sourceMain = git(f.source, 'rev-parse', 'refs/heads/main');
  const sessionCommit = git(work, 'rev-parse', 'HEAD');
  git(work, 'symbolic-ref', 'HEAD', 'refs/heads/main');

  const refused = await refusal(() => rollback(f, session, second.id));
  expect(refused.code).toBe('worktree_head_attached');
  expect(git(f.source, 'rev-parse', 'refs/heads/main')).toBe(sourceMain);
  expect(readFileSync(path.join(work, 'answer.txt'), 'utf8')).toBe('header\n');
  expect(existsSync(path.join(work, 'later.txt'))).toBe(true);
  expect(current(f, session.id).rollback_pending).toBeUndefined();
  expect(git(f.source, 'rev-parse', 'refs/heads/main')).not.toBe(sessionCommit);
  expect(events(f, 'session.rolled_back')).toEqual([]);
});
