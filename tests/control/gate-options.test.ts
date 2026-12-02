import { expect, it, vi } from 'vitest';
import type { Project, Session, Workspace } from '@pantheon/domain';
import * as validation from '../../packages/control/dist/validation-executor.js';
import { awaitWorkspaceReady, eventually, user } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

const result = (exit_code: number | null = 0, timedOut = false): validation.ValidationResult => ({
  exit_code,
  timedOut,
  signal: null,
  duration_ms: 1,
  stdout: Buffer.alloc(0),
  stderr: Buffer.alloc(0),
  log: Buffer.alloc(0),
  tail: exit_code ? 'check failed' : '',
  stdout_sha256: '',
  stderr_sha256: '',
  output_truncated: false,
});
async function setup(commands: object[]) {
  const f = await workbenchFixture({ delay: 1 });
  const session = await f.create();
  await awaitWorkspaceReady(f.control, session.workspace_id!);
  await eventually(
    () => f.turns(session.id).every((t) => t.state === 'completed'),
    () => f.control.tick(),
  );
  await f.call(
    'project.gate.set',
    { project_id: f.project.id, root: f.source, commands },
    f.store.must<Project>('projects', f.project.id).revision,
  );
  return { f, session, workspace: f.store.must<Workspace>('workspaces', session.workspace_id!) };
}
const run = (f: Awaited<ReturnType<typeof workbenchFixture>>, session: Session) =>
  f.call(
    'session.gates.run',
    { session_id: session.id },
    f.store.must<Session>('sessions', session.id).revision,
  );

it('updates the live split after each step and never counts a skipped or disabled step as passed', async () => {
  const release = Promise.withResolvers<validation.ValidationResult>();
  const execute = vi
    .spyOn(validation, 'runValidationCommand')
    .mockImplementation(async (input) =>
      input.argv[0] === 'wait' ? release.promise : result(input.argv[0] === 'optional' ? 3 : 0),
    );
  const { f, session } = await setup([
    { name: 'disabled', argv: ['disabled'], enabled: false },
    { name: 'pass', argv: ['pass'] },
    { name: 'optional', argv: ['optional'], skippable: true },
    { name: 'wait', argv: ['wait'] },
  ]);
  await run(f, session);
  await eventually(
    () => execute.mock.calls.some(([input]) => input.argv[0] === 'wait'),
    () => f.control.tick(),
  );
  expect(f.list().find((s) => s.id === session.id)?.gate).toMatchObject({
    passed: 1,
    failed: 0,
    skipped: 1,
    running: 1,
  });
  release.resolve(result());
  await eventually(
    () => !f.control.sessionGates(user, session.id).running,
    () => f.control.tick(),
  );
  expect(execute.mock.calls.map(([input]) => input.argv[0])).toEqual(['pass', 'optional', 'wait']);
  expect(f.control.sessionGates(user, session.id).last?.results).toContainEqual(
    expect.objectContaining({ name: 'optional', state: 'skipped', reason: 'check failed' }),
  );
});

it('runs daemon gates in a fresh clone and session gates in the session workspace', async () => {
  const execute = vi.spyOn(validation, 'runValidationCommand').mockResolvedValue(result());
  const { f, session, workspace } = await setup([{ name: 'check', argv: ['check'] }]);
  const idle = () =>
    eventually(
      () => !f.control.sessionGates(user, session.id).running,
      () => f.control.tick(),
    );
  await run(f, session);
  await idle();
  expect(execute.mock.calls[0]![0].cwd).not.toBe(workspace.path);
  f.call('workflow.policy.set', { project_id: f.project.id, gate_runner: 'session' });
  await run(f, session);
  await idle();
  expect(execute.mock.calls[1]![0]).toMatchObject({ cwd: workspace.path });
});
