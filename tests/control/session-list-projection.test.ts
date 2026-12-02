import { expect, it } from 'vitest';
import { hash, type Approval, type Project, type Session, type Workspace } from '@pantheon/domain';
import { waitOutStatusReuse } from '../helpers.js';
import { git, workbenchFixture, idleSession } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

const current = (f: Fixture, sessionId: string) => f.store.must<Session>('sessions', sessionId);
const listed = (f: Fixture, sessionId: string) => f.list().find((row) => row.id === sessionId)!;

function pendingRequest(
  f: Fixture,
  sessionId: string,
  id: string,
  tool: string,
  fields: Partial<Approval> = {},
) {
  f.store.insert<Approval>('approvals', {
    id,
    revision: 1,
    project_id: f.project.id,
    kind: 'permission',
    session_id: sessionId,
    request_id: `request-${id}`,
    tool,
    input_hash: id,
    decider: 'user',
    state: 'pending',
    created_at: f.store.now(),
    ...(tool === 'AskUserQuestion'
      ? {
          questions: [
            {
              question: 'Which format?',
              header: 'Format',
              options: [
                { label: 'CSV', description: 'Comma separated' },
                { label: 'JSON', description: 'Structured' },
              ],
              multiSelect: false,
            },
          ],
        }
      : {}),
    ...fields,
  });
}

async function setGate(f: Fixture) {
  await f.call<Project>(
    'project.gate.set',
    {
      project_id: f.project.id,
      root: f.source,
      commands: [
        { name: 'Prints ok', argv: [process.execPath, '-e', "process.stdout.write('ok')"] },
      ],
    },
    f.store.must<Project>('projects', f.project.id).revision,
  );
}

/** Records a gate run of the worktree's current HEAD. */
function gateChecked(f: Fixture, sessionId: string, exitCode: number) {
  const session = current(f, sessionId);
  const workspace = f.store.must<Workspace>('workspaces', session.workspace_id!);
  return f.store.event('session.gate_checked', session, session.project_id, {
    workspace_id: session.workspace_id,
    commit: git(workspace.path, 'rev-parse', 'HEAD'),
    check_spec_hash: hash(
      Object.values(f.store.must<Project>('projects', f.project.id).gates ?? {})[0],
    ),
    results: [
      {
        name: 'Prints ok',
        argv: ['node'],
        exit_code: exitCode,
        duration_ms: 5,
        timed_out: false,
        output: '',
      },
    ],
  });
}

it('tells a permission request from a question while the session waits', async () => {
  const f = await workbenchFixture();
  const { session: asking } = await idleSession(f),
    { session: permitting } = await idleSession(f);
  expect(listed(f, asking.id)).not.toHaveProperty('waiting_kind');
  pendingRequest(f, asking.id, 'question-request', 'AskUserQuestion');
  pendingRequest(f, permitting.id, 'bash-request', 'Bash');
  expect(listed(f, asking.id)).toMatchObject({ state: 'waiting', waiting_kind: 'question' });
  expect(listed(f, permitting.id)).toMatchObject({ state: 'waiting', waiting_kind: 'approval' });
  pendingRequest(f, asking.id, 'edit-request', 'Edit');
  expect(listed(f, asking.id)).toMatchObject({ waiting: 2, waiting_kind: 'approval' });
});

it('summarizes the latest gate run as passed or failed with its end time', async () => {
  const f = await workbenchFixture();
  const { session: passing } = await idleSession(f),
    { session: failing } = await idleSession(f);
  await setGate(f);
  const passed = gateChecked(f, passing.id, 0);
  gateChecked(f, failing.id, 0);
  const failed = gateChecked(f, failing.id, 3);
  expect(listed(f, passing.id).gate).toEqual({
    state: 'passed',
    passed: 1,
    failed: 0,
    skipped: 0,
    running: 0,
    finished_at: new Date(passed.created_at).toISOString(),
  });
  expect(listed(f, failing.id).gate).toEqual({
    state: 'failed',
    passed: 0,
    skipped: 0,
    failed: 1,
    running: 0,
    finished_at: new Date(failed.created_at).toISOString(),
  });
});

it('marks the gate stale once the worktree head left the commit the run checked', async () => {
  const f = await workbenchFixture();
  const { session } = await idleSession(f);
  await setGate(f);
  const checked = gateChecked(f, session.id, 0);
  expect(listed(f, session.id).gate).toMatchObject({ state: 'passed' });
  const workspace = f.store.must<Workspace>('workspaces', session.workspace_id!);
  git(workspace.path, 'commit', '--quiet', '--allow-empty', '-m', 'Commit outside a turn');
  waitOutStatusReuse();
  await f.prefetch();
  expect(listed(f, session.id).gate).toEqual({
    state: 'stale',
    passed: 1,
    skipped: 0,
    failed: 0,
    running: 0,
    finished_at: new Date(checked.created_at).toISOString(),
  });
});
