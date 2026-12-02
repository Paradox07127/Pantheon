import { expect, it, vi } from 'vitest';
import type { Session } from '@pantheon/domain';
import { projectSetupSkill } from '../../packages/control/src/project-setup-skill.js';
import { awaitWorkspaceReady, eventually } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

/** The model input of the first turn of a session created with these extra fields. */
async function firstInput(extra: Record<string, unknown>) {
  const f = await workbenchFixture();
  const send = vi.spyOn(f.adapter, 'send');
  const start = vi.spyOn(f.adapter, 'start');
  const session = await f.call<Session>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    input: 'A habit tracker for runners',
    ...extra,
  });
  await awaitWorkspaceReady(f.control, session.workspace_id!);
  await eventually(
    () => send.mock.calls.length > 0,
    () => f.control.tick(),
  );
  return {
    f,
    session,
    input: send.mock.calls[0]![1].input as string,
    spec: start.mock.calls[0]![0],
  };
}

it('opens a project setup session whose first message starts with the setup guide', async () => {
  const { f, session, input } = await firstInput({ purpose: 'project_setup' });
  expect(input.indexOf(projectSetupSkill)).toBeGreaterThanOrEqual(0);
  expect(input.indexOf(projectSetupSkill)).toBeLessThan(
    input.indexOf('A habit tracker for runners'),
  );
  // The thread shows only what the user wrote.
  expect(f.turns(session.id)[0]!.input).toBe('A habit tracker for runners');
  expect(session.workspace_id).toBeDefined();
});
