import { expect, it, vi } from 'vitest';
import { hash, type Principal, type Project, type Session, type Workspace } from '@pantheon/domain';
import { user } from '../helpers.js';
import { workbenchFixture, idleSession } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

const current = (f: Fixture, sessionId: string) => f.store.must<Session>('sessions', sessionId);
const patch = (f: Fixture, sessionId: string, fields: Partial<Session>) => {
  const session = current(f, sessionId);
  return f.store.update<Session>('sessions', { ...session, ...fields }, session.revision);
};

async function setGate(f: Fixture) {
  await f.call<Project>(
    'project.gate.set',
    {
      project_id: f.project.id,
      root: f.source,
      commands: [{ name: 'Check', argv: [process.execPath, '-e', 'process.exit(1)'] }],
    },
    f.store.must<Project>('projects', f.project.id).revision,
  );
}

function gateChecked(f: Fixture, sessionId: string, exitCode: number, acceptance: string[] = []) {
  const session = current(f, sessionId);
  return f.store.event('session.gate_checked', session, session.project_id, {
    workspace_id: session.workspace_id,
    commit: 'a'.repeat(40),
    check_spec_hash: hash([
      ...acceptance.map((command) => ({ name: command, argv: ['/bin/sh', '-c', command] })),
      ...(Object.values(f.store.must<Project>('projects', f.project.id).gates ?? {})[0] ?? []),
    ]),
    results: [
      {
        name: 'Check',
        argv: ['node'],
        exit_code: exitCode,
        duration_ms: 5,
        timed_out: false,
        output: '',
      },
    ],
  });
}
function blockMerge(f: Fixture, sessionId: string) {
  const session = patch(f, sessionId, { merge: { state: 'blocked', reason: 'rebase_conflict' } });
  return f.store.event('session.merge_blocked', session, session.project_id, session.merge);
}

it.each(['closed', 'failed', 'cancelled'] as const)(
  'lists a failed worktree session after %s with the failure time',
  async (failure) => {
    const f = await workbenchFixture();
    const { session } = await idleSession(f);
    if (failure !== 'closed') {
      const workspace = f.store.must<Workspace>('workspaces', session.workspace_id!);
      f.store.update<Workspace>(
        'workspaces',
        { ...workspace, provisioning: { ...workspace.provisioning!, state: failure } },
        workspace.revision,
      );
    }
    const failed = patch(f, session.id, { state: 'closed' });
    const event = f.store.event('session.closed', failed, failed.project_id, {
      reason: failure === 'closed' ? 'reconciliation' : 'workspace_failed',
    });
    expect(f.control.needsYou(user, f.project.id).items).toEqual([
      {
        source: { table: 'sessions', id: session.id, revision: failed.revision },
        kind: 'session.failed',
        project_id: f.project.id,
        status: 'closed',
        created_at: event.created_at,
        reason: 'session_failed',
        decision: 'other',
        actions: [],
      },
    ]);
  },
);

it('lists the latest failed gate with its event time and clears it after a passing gate', async () => {
  const f = await workbenchFixture();
  const { session } = await idleSession(f);
  await setGate(f);
  gateChecked(f, session.id, 0);
  const event = gateChecked(f, session.id, 1);
  expect(f.control.needsYou(user, f.project.id).items).toEqual([
    {
      source: { table: 'sessions', id: session.id, revision: session.revision },
      kind: 'session.gate_failed',
      project_id: f.project.id,
      status: 'open',
      created_at: event.created_at,
      reason: 'gate_failed',
      decision: 'other',
      actions: [],
    },
  ]);
  gateChecked(f, session.id, 0);
  expect(f.control.needsYou(user).items).toEqual([]);
});

it('leaves all new session items out for a planner', async () => {
  const f = await workbenchFixture();
  const { session: failed } = await idleSession(f),
    { session: gated } = await idleSession(f),
    { session: blocked } = await idleSession(f);
  patch(f, failed.id, { state: 'closed' });
  await setGate(f);
  gateChecked(f, gated.id, 1);
  blockMerge(f, blocked.id);
  const planner: Principal = { id: 'planner', role: 'planner', project_id: f.project.id };
  expect(f.control.needsYou(user).items).toHaveLength(3);
  expect(f.control.needsYou(planner).items).toEqual([]);
});

/** Runs the store clock ahead of the wall clock; returns how to move it further. */
function skewedClock(f: Fixture) {
  let skew = 0;
  vi.spyOn(f.store, 'now').mockImplementation(() => Date.now() + skew);
  return (ms: number) => {
    skew += ms;
  };
}

it('lists a merge that has run for over 30 minutes without a gate process', async () => {
  const f = await workbenchFixture();
  const { session } = await idleSession(f);
  const advance = skewedClock(f);
  const merging = patch(f, session.id, { merge: { state: 'running' } });
  const started = f.store.event('session.merge_started', merging, merging.project_id, {});
  const items = () => f.control.needsYou(user, f.project.id).items;
  advance(29 * 60_000);
  expect(items()).toEqual([]);
  advance(2 * 60_000);
  expect(items()).toEqual([
    {
      source: { table: 'sessions', id: session.id, revision: merging.revision },
      kind: 'session.failed',
      project_id: f.project.id,
      status: 'open',
      created_at: started.created_at,
      reason: 'merge_stuck',
      decision: 'other',
      actions: [],
      next_step: expect.any(String),
    },
  ]);
});
