import { expect, it } from 'vitest';
import type { EnvironmentCheck, Principal, Project } from '@pantheon/domain';
import { eventually, insideSandbox, user } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

const rowOf = (f: Fixture, id: string) => f.store.must<EnvironmentCheck>('environment_checks', id);

async function ended(f: Fixture, row: EnvironmentCheck): Promise<EnvironmentCheck> {
  await eventually(
    () => rowOf(f, row.id).state !== 'running',
    () => f.control.tick(),
    20000,
  );
  return rowOf(f, row.id);
}

async function setGate(f: Fixture, argv: string[]) {
  await f.call<Promise<Project>>(
    'project.gate.set',
    { project_id: f.project.id, root: f.source, commands: [{ name: 'Gate', argv }] },
    f.store.must<Project>('projects', f.project.id).revision,
  );
}

const verify = (f: Fixture, principal?: Principal) =>
  f.call<EnvironmentCheck[]>(
    'project.environment.verify',
    { project_id: f.project.id },
    null,
    principal,
  );

it.skipIf(insideSandbox)(
  'runs the user check of each root with a gate and lists it newest first',
  async () => {
    const f = await workbenchFixture();
    await setGate(f, ['sh', '-c', 'true']);
    const [row, ...more] = verify(f);
    expect(more).toEqual([]);
    expect(row).toMatchObject({ root: f.source, state: 'running', cause: { kind: 'user' } });
    await ended(f, row!);
    const [again] = verify(f);
    await ended(f, again!);
    expect(
      f.control
        .environmentChecks(user, { project_id: f.project.id })
        .map((check) => [check.id, check.state, check.cause]),
    ).toEqual([
      [again!.id, 'passed', { kind: 'user' }],
      [row!.id, 'passed', { kind: 'user' }],
    ]);
    expect(f.control.environmentChecks(user, { project_id: f.project.id, limit: 1 })).toHaveLength(
      1,
    );
    expect(
      f.control.environmentChecks(user, { project_id: f.project.id, baseline_id: 'other' }),
    ).toEqual([]);
  },
);

it.each<[string, Principal]>([
  ['a writer', { id: 'session:writer', role: 'writer' }],
  ['a personal agent', { id: 'personal:k1', role: 'personal' }],
])('refuses the check and the list to %s', async (_, principal) => {
  const f = await workbenchFixture();
  await setGate(f, ['sh', '-c', 'true']);
  expect(() => verify(f, principal)).toThrow(
    expect.objectContaining({ code: 'permission_denied' }),
  );
  expect(() => f.control.environmentChecks(principal, { project_id: f.project.id })).toThrow(
    expect.objectContaining({ code: 'permission_denied' }),
  );
  expect(f.store.list('environment_checks')).toEqual([]);
});
