import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import type {
  Bot,
  Principal,
  ProjectPlan,
  Session,
  SessionTurn,
  Workspace,
} from '@pantheon/domain';
import { NOTICE_HOLD_MS } from '../../packages/control/dist/conductor.js';
import { usesPantheonTools, type ControlContext } from '../../packages/control/dist/context.js';
import { releaseIdleConversations } from '../../packages/control/dist/session.js';
import { workbenchSessionSpec } from '../../packages/control/dist/workbench-turn-spec.js';
import { awaitWorkspaceReady, eventually, passTime, settle, user } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

const ctxOf = (f: Fixture) => (f.control as unknown as { ctx: ControlContext }).ctx;
const row = (f: Fixture, sessionId: string) => f.store.must<Session>('sessions', sessionId);
const script = (...steps: object[]) => `fixture-script\n${JSON.stringify(steps)}`;
const REVIEW_LINE =
  'Review it with request_review, land it with report_ready, or read it in its worktree.';
const COMMITS_LINE = 'Find its branch with read_state.';

const principalOf = (f: Fixture, sessionId: string, role: Principal['role']): Principal => ({
  id: `session:${sessionId}`,
  role,
  project_id: f.project.id,
  session_id: sessionId,
  expires_at: f.store.now() + 60000,
});

async function openConductor(f: Fixture, workspace?: 'in_place') {
  const session = await f.call<Promise<Session>>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    input: 'Ship the export',
    purpose: 'conductor',
    ...(workspace ? { workspace } : {}),
  });
  await settle(f, session);
  return session;
}

const spawn = (
  f: Fixture,
  callerId: string,
  input: string,
  role: Principal['role'] = 'conductor',
) =>
  f.call<Promise<{ session_id: string }>>(
    'conductor.spawn',
    { runtime: f.adapter.name, input },
    null,
    principalOf(f, callerId, role),
  );

function refusal(fn: () => unknown): { code?: string; message?: string } {
  try {
    fn();
  } catch (error) {
    return error as { code?: string; message?: string };
  }
  throw new Error('Expected the command to fail');
}

const trackerTurns = (f: Fixture, sessionId: string) =>
  f.turns(sessionId).filter((turn) => turn.origin === 'notice');

/** Commits one file in the folder and leaves another uncommitted; returns the commit. */
function commitAndLeaveDirty(folder: string) {
  writeFileSync(path.join(folder, 'committed.txt'), 'kept\n');
  git(folder, 'add', 'committed.txt');
  git(folder, 'commit', '--quiet', '-m', 'Add the committed file');
  writeFileSync(path.join(folder, 'uncommitted.txt'), 'left behind\n');
  return git(folder, 'rev-parse', 'HEAD');
}

async function expectPlainWorktreeFrom(
  f: Fixture,
  callerId: string,
  sessionId: string,
  head: string,
) {
  const spawned = row(f, sessionId);
  expect(spawned).toMatchObject({ runtime: f.adapter.name, spawned_by: { session_id: callerId } });
  for (const field of ['conductor', 'lead', 'task', 'project_setup'])
    expect(spawned).not.toHaveProperty(field);
  expect(f.turns(sessionId)[0]!.input).toBe('Port the parser');
  const workspace = await awaitWorkspaceReady(f.control, spawned.workspace_id!);
  expect(workspace.kind).toBe('linked_worktree');
  expect(git(workspace.path, 'rev-parse', 'HEAD')).toBe(head);
  expect(existsSync(path.join(workspace.path, 'committed.txt'))).toBe(true);
  expect(existsSync(path.join(workspace.path, 'uncommitted.txt'))).toBe(false);
  expect(usesPantheonTools(ctxOf(f), row(f, sessionId))).toBe(false);
  const spec = workbenchSessionSpec(ctxOf(f), row(f, sessionId));
  expect(spec.pantheon_mcp).toBeUndefined();
  expect(spec.user_session).toBe(true);
  expect(spec.control_instructions).toBe('');
}

it('opens a plain worktree session from the committed head of a worktree conductor', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const folder = f.store.must<Workspace>('workspaces', conductor.workspace_id!).path;
  const head = commitAndLeaveDirty(folder);

  const { session_id } = await spawn(f, conductor.id, 'Port the parser');

  await expectPlainWorktreeFrom(f, conductor.id, session_id, head);
});

it('tells the conductor once when a turn of the session it spawned completes', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);

  const { session_id } = await spawn(
    f,
    conductor.id,
    script({ write: { path: 'docs.txt', text: 'docs\n' } }, { commit: 'Write the docs' }),
  );
  await settle(f, row(f, session_id));
  passTime(f.store, NOTICE_HOLD_MS);
  await eventually(
    () => trackerTurns(f, conductor.id).length === 1,
    () => f.control.tick(),
  );

  const text = trackerTurns(f, conductor.id)[0]!.input;
  expect(text).toMatch(/^\[completed\] \[Pantheon\] /);
  expect(text).toContain(session_id);
  expect(text).toContain(f.adapter.name);
  expect(text).toContain(COMMITS_LINE);
  expect(text).not.toContain('ahead of');
  expect(text.endsWith(REVIEW_LINE)).toBe(true);
  // Closing the idle process ends the same turn a second time.
  releaseIdleConversations(ctxOf(f), f.project.id);
  await eventually(
    () =>
      f.store
        .events(0, f.project.id, 10000, ['session.process_closed'])
        .some((event) => event.aggregate_id === session_id),
    () => f.control.tick(),
  );
  await settle(f, row(f, conductor.id));
  expect(trackerTurns(f, conductor.id)).toHaveLength(1);

  f.call('session.send', { session_id, input: 'Look again' }, row(f, session_id).revision);
  await settle(f, row(f, session_id));
  passTime(f.store, NOTICE_HOLD_MS);
  await eventually(
    () => trackerTurns(f, conductor.id).length === 2,
    () => f.control.tick(),
  );
  expect(trackerTurns(f, conductor.id)[1]!.input).toContain(COMMITS_LINE);
});

it('refuses a plan item behind an unfinished milestone and adds the new session to an open one', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const actor = principalOf(f, conductor.id, 'conductor');
  await f.call(
    'conductor.plan_set',
    {
      milestones: [
        { id: 'first', title: 'Parser ships' },
        { id: 'second', title: 'Writer ships' },
      ],
      items: [
        { id: 'parser', title: 'Parse the export format', milestone: 'first' },
        { id: 'writer', title: 'Write the export file', milestone: 'second' },
        { id: 'gone', title: 'Old idea', dropped: true },
      ],
    },
    0,
    actor,
  );
  const spawnFor = (planItem: string) =>
    f.call<Promise<{ session_id: string }>>(
      'conductor.spawn',
      { runtime: f.adapter.name, input: 'Port the parser', plan_item: planItem },
      null,
      actor,
    );

  expect(refusal(() => spawnFor('writer'))).toMatchObject({
    code: 'invalid_state',
    message: expect.stringContaining('Parser ships'),
  });
  expect(refusal(() => spawnFor('missing')).code).toBe('invalid_input');
  expect(refusal(() => spawnFor('gone')).code).toBe('invalid_input');
  const { session_id } = await spawnFor('parser');

  const plan = f.store.must<ProjectPlan>('project_plans', f.project.id);
  expect(plan.items[0]!.session_ids).toEqual([session_id]);
  expect(f.control.projectPlanHistory(user, f.project.id).revisions[0]).toMatchObject({
    revision: plan.revision,
    author: conductor.id,
  });
});

it('refuses the user, a planner and a writer, and tells no one about a session the user opened', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const caller = await f.create('Plan the export');
  await settle(f, caller);
  const input = { runtime: f.adapter.name, input: 'Port the parser' };

  expect(refusal(() => f.call('conductor.spawn', input)).code).toBe('permission_denied');
  expect(refusal(() => spawn(f, caller.id, 'Port the parser', 'planner')).code).toBe(
    'permission_denied',
  );
  expect(refusal(() => spawn(f, caller.id, 'Port the parser', 'writer')).code).toBe(
    'permission_denied',
  );

  const plain = await f.create('Explain the answer file');
  await settle(f, plain);
  releaseIdleConversations(ctxOf(f), f.project.id);
  await settle(f, row(f, plain.id));
  await settle(f, row(f, conductor.id));
  expect(
    f.store.list<SessionTurn>('session_turns').filter((turn) => turn.origin === 'notice'),
  ).toEqual([]);
});

it('refuses a bot without dispatch and lets a delivery bot direct the sessions it spawned', async () => {
  const f = await workbenchFixture();
  const createBot = async (template: string, name: string) => {
    const bot = await f.call<Promise<Bot>>('bot.create', {
      project_id: f.project.id,
      template,
      name,
      runtime: f.adapter.name,
    });
    await settle(f, row(f, bot.session_id!));
    return bot;
  };
  const coordinator = await createBot('coordinator', 'Coordinator');
  const shipper = await createBot('delivery', 'Shipper');

  expect(refusal(() => spawn(f, coordinator.session_id!, 'Port the parser')).code).toBe(
    'permission_denied',
  );
  const { session_id } = await spawn(f, shipper.session_id!, 'Port the parser');
  expect(row(f, session_id)).toMatchObject({
    spawned_by: { session_id: shipper.session_id },
    owner_bot_id: shipper.id,
  });
  await settle(f, row(f, session_id));

  const spawned = row(f, session_id);
  f.store.update<Session>(
    'sessions',
    { ...spawned, spawned_by: { session_id: 'an-earlier-bot-session' } },
    spawned.revision,
  );
  const message = (callerId: string) =>
    f.call<{ turn_id: string }>(
      'conductor.message',
      { session_id, text: 'Add the tests' },
      null,
      principalOf(f, callerId, 'conductor'),
    );
  expect(refusal(() => message(coordinator.session_id!)).code).toBe('permission_denied');
  expect(message(shipper.session_id!).turn_id).toEqual(expect.any(String));
});

it('checks out a new branch for a spawned session and refuses a branch that exists', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const folder = f.store.must<Workspace>('workspaces', conductor.workspace_id!).path;
  const spawnOn = (branch: string, more: Record<string, unknown> = {}) =>
    f.call<Promise<{ session_id: string }>>(
      'conductor.spawn',
      { runtime: f.adapter.name, input: 'Port the parser', branch, ...more },
      null,
      principalOf(f, conductor.id, 'conductor'),
    );

  const { session_id } = await spawnOn('parser-port');
  const workspace = await awaitWorkspaceReady(f.control, row(f, session_id).workspace_id!);

  expect(git(workspace.path, 'symbolic-ref', 'HEAD')).toBe('refs/heads/parser-port');
  expect(git(workspace.path, 'rev-parse', 'HEAD')).toBe(git(folder, 'rev-parse', 'HEAD'));
  await expect(spawnOn('parser-port')).rejects.toMatchObject({ code: 'branch_exists' });
  await expect(spawnOn('main')).rejects.toMatchObject({ code: 'branch_exists' });
  expect(
    refusal(() => spawnOn('parser-pair', { runtime: undefined, runtimes: ['first', 'second'] }))
      .code,
  ).toBe('invalid_input');
});
