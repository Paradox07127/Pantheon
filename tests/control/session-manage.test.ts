import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import type {
  Approval,
  Principal,
  Review,
  Session,
  SessionTurn,
  Workspace,
} from '@pantheon/domain';
import type { ControlContext } from '../../packages/control/dist/context.js';
import { awaitWorkspaceReady, eventually, user } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

const current = (f: Fixture, sessionId: string) => f.store.must<Session>('sessions', sessionId);
const planner = (f: Fixture): Principal => ({
  id: 'planner',
  role: 'planner',
  project_id: f.project.id,
});
const run = <T = Session>(
  f: Fixture,
  type: 'session.pin' | 'session.archive' | 'session.unarchive' | 'session.delete',
  sessionId: string,
  extra: Record<string, unknown> = {},
  principal: Principal = user,
) =>
  f.call<T>(type, { session_id: sessionId, ...extra }, current(f, sessionId).revision, principal);
const end = (f: Fixture, sessionId: string, fields: Partial<Session>) => {
  const session = current(f, sessionId);
  return f.store.update<Session>(
    'sessions',
    { ...session, state: 'closed', ...fields },
    session.revision,
  );
};
const kinds = (f: Fixture, sessionId: string) =>
  f.store
    .events(0, undefined, 100000)
    .filter((event) => event.aggregate_id === sessionId)
    .map((event) => event.kind);

it('pins and unpins a session for the user only', async () => {
  const f = await workbenchFixture();
  const session = await f.create();
  expect(() => run(f, 'session.pin', session.id, { pinned: true }, planner(f))).toThrow(
    expect.objectContaining({ code: 'permission_denied' }),
  );
  const pinned = run(f, 'session.pin', session.id, { pinned: true });
  expect(pinned.pinned_at).toBe(new Date(Date.parse(pinned.pinned_at!)).toISOString());
  expect(f.list()[0]).toMatchObject({ id: session.id, pinned_at: pinned.pinned_at });
  const unpinned = run(f, 'session.pin', session.id, { pinned: false });
  expect(unpinned).not.toHaveProperty('pinned_at');
  expect(f.list()[0]).not.toHaveProperty('pinned_at');
  expect(kinds(f, session.id)).toEqual(
    expect.arrayContaining(['session.pinned', 'session.unpinned']),
  );
});

it('archives an ended session, keeps it listed and restores it', async () => {
  const f = await workbenchFixture();
  const session = await f.create();
  expect(() => run(f, 'session.archive', session.id)).toThrow(
    expect.objectContaining({ code: 'invalid_state' }),
  );
  end(f, session.id, { outcome: 'discarded' });
  expect(() => run(f, 'session.archive', session.id, {}, planner(f))).toThrow(
    expect.objectContaining({ code: 'permission_denied' }),
  );
  const archived = run(f, 'session.archive', session.id);
  expect(typeof archived.archived_at).toBe('string');
  expect(f.list()).toMatchObject([
    { id: session.id, state: 'discarded', archived_at: archived.archived_at },
  ]);
  expect(() => run(f, 'session.unarchive', session.id, {}, planner(f))).toThrow(
    expect.objectContaining({ code: 'permission_denied' }),
  );
  expect(run(f, 'session.unarchive', session.id)).not.toHaveProperty('archived_at');
  expect(f.list()[0]).not.toHaveProperty('archived_at');
  expect(kinds(f, session.id)).toEqual(
    expect.arrayContaining(['session.archived', 'session.unarchived']),
  );
});

it('deletes a running worktree session: closes its process, removes its worktree and rows, keeps its events', async () => {
  const f = await workbenchFixture({ delay: 4000 });
  const ctx = (f.control as unknown as { ctx: ControlContext }).ctx;
  const upload = f.control.addAttachment(
    user,
    f.project.id,
    'notes.txt',
    'text/plain',
    new TextEncoder().encode('notes'),
  );
  const session = await f.call<Session>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    input: 'Read the notes',
    attachments: [upload.id],
    // A session the user opened has no managed native store to remove.
    purpose: 'project_setup',
  });
  const workspace = await awaitWorkspaceReady(f.control, session.workspace_id!);
  await eventually(
    () => f.turns(session.id)[0]?.state === 'running',
    () => f.control.tick(),
  );
  const nativeDir = current(f, session.id).native_state_dir!;
  mkdirSync(nativeDir, { recursive: true });
  const uploaded = path.join(f.root, 'state/attachments', f.project.id, upload.id);
  expect(existsSync(uploaded)).toBe(true);
  const title = current(f, session.id).title;

  run(f, 'session.delete', session.id);
  await eventually(
    () => f.store.get<Session>('sessions', session.id) === undefined,
    () => f.control.tick(),
  );
  await eventually(
    () => f.store.must<Workspace>('workspaces', workspace.id).removed_at !== undefined,
    () => f.control.tick(),
  );
  expect([...ctx.handles.values()].some((h) => h.platform_session_id === session.id)).toBe(false);
  expect(existsSync(workspace.path)).toBe(false);
  expect(f.turns(session.id)).toEqual([]);
  expect(
    f.store.list<Approval>('approvals').filter((approval) => approval.session_id === session.id),
  ).toEqual([]);
  expect(f.list()).toEqual([]);
  expect(existsSync(uploaded)).toBe(false);
  expect(existsSync(nativeDir)).toBe(false);
  expect(kinds(f, session.id)).toEqual(
    expect.arrayContaining(['session.opened', 'session.discarded', 'session.deleted']),
  );
  expect(
    f.store
      .events(0, undefined, 100000)
      .find((event) => event.kind === 'session.deleted' && event.aggregate_id === session.id)
      ?.payload,
  ).toEqual({ title });
});

it('deletes an ended session with its reviews and keeps native history outside the state root or still in use', async () => {
  const f = await workbenchFixture();
  const outside = path.join(f.root, 'outside-history'),
    shared = path.join(f.root, 'state/native-sessions/shared');
  for (const directory of [outside, shared]) {
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, 'history.jsonl'), '{}\n');
  }
  const legacy = await f.create('Legacy history'),
    first = await f.create('First sharer'),
    second = await f.create('Second sharer');
  end(f, legacy.id, { outcome: 'discarded', native_state_dir: outside });
  end(f, first.id, { outcome: 'discarded', native_state_dir: shared });
  end(f, second.id, { outcome: 'discarded', native_state_dir: shared });
  f.store.insert<Review>('reviews', {
    id: 'review-of-first',
    revision: 1,
    project_id: f.project.id,
    session_id: first.id,
    round: 1,
    runtimes: ['codex'],
    state: 'completed',
    findings: [],
    session_ids: [],
  });

  // Files go once the command has committed.
  const committed = () => new Promise((resolve) => setImmediate(resolve));
  run(f, 'session.delete', legacy.id);
  await committed();
  expect(f.store.get<Session>('sessions', legacy.id)).toBeUndefined();
  expect(existsSync(outside)).toBe(true);
  run(f, 'session.delete', first.id);
  await committed();
  expect(f.store.get<Review>('reviews', 'review-of-first')).toBeUndefined();
  expect(existsSync(shared)).toBe(true);
  run(f, 'session.delete', second.id);
  await committed();
  expect(existsSync(shared)).toBe(false);
  expect(
    f.store
      .list<SessionTurn>('session_turns')
      .filter((turn) => [legacy.id, first.id, second.id].includes(turn.session_id)),
  ).toEqual([]);
  expect(f.store.list<Workspace>('workspaces').map((workspace) => workspace.id)).toEqual(
    expect.arrayContaining([legacy.workspace_id, first.workspace_id, second.workspace_id]),
  );
});
