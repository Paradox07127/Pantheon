import { expect, it, vi } from 'vitest';
import type { Session, SessionSpec } from '@pantheon/domain';
import { awaitWorkspaceReady, eventually, user } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

const createWith = (f: Fixture, model: string, effort: string) =>
  f.call<Promise<Session>>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    model,
    effort,
    input: 'Rename the answer file and explain why',
  });

async function runningSession(f: Fixture): Promise<Session> {
  const session = await createWith(f, 'fixture', 'low');
  await awaitWorkspaceReady(f.control, session.workspace_id!);
  await eventually(
    () => f.turns(session.id)[0]!.state === 'running',
    () => f.control.tick(),
  );
  return session;
}

it('starts a session with the requested effort and lists it', async () => {
  const f = await workbenchFixture();
  const session = await createWith(f, 'fixture', 'high');
  expect(session).toMatchObject({ requested_model: 'fixture', requested_effort: 'high' });
  expect(f.list()[0]).toMatchObject({ model: 'fixture', effort: 'high' });
  await awaitWorkspaceReady(f.control, session.workspace_id!);
  await eventually(
    () => f.start.mock.calls.length > 0,
    () => f.control.tick(),
  );
  expect(f.start.mock.calls[0]![0] as SessionSpec).toMatchObject({
    model: 'fixture',
    effort: 'high',
  });
});

it('changes the model of a live native session through the runtime', async () => {
  const f = await workbenchFixture({ delay: 400 });
  const setModel = vi.fn(async () => ({ ok: true }));
  Object.assign(f.adapter, { setModel });
  const session = await runningSession(f);
  f.call(
    'session.setModel',
    { session_id: session.id, model: 'fixture-next', effort: 'high' },
    f.store.must<Session>('sessions', session.id).revision,
  );
  await eventually(() => setModel.mock.calls.length > 0);
  expect(setModel).toHaveBeenCalledWith(
    expect.objectContaining({ platform_session_id: session.id }),
    'fixture-next',
    'high',
  );
});

it('lists the models of a runtime', async () => {
  const f = await workbenchFixture();
  expect(await f.control.runtimeModels(user, f.project.id, f.adapter.name)).toEqual([
    {
      id: 'fixture',
      label: 'Fixture',
      permission_modes: ['plan', 'ask', 'auto_edit'],
      efforts: ['low', 'high'],
      default_effort: 'low',
      default: true,
    },
  ]);
});
