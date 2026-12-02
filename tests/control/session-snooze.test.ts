import { expect, it } from 'vitest';
import type { Principal, Session } from '@pantheon/domain';
import { awaitWorkspaceReady, eventually, user } from '../helpers.js';
import { workbenchFixture, idleSession } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

const script = (...steps: object[]) => `fixture-script\n${JSON.stringify(steps)}`;
const current = (f: Fixture, sessionId: string) => f.store.must<Session>('sessions', sessionId);
const planner = (f: Fixture): Principal => ({
  id: 'planner',
  role: 'planner',
  project_id: f.project.id,
});
const snooze = (f: Fixture, sessionId: string, snoozed = true, principal: Principal = user) =>
  f.call<Session>(
    'session.snooze',
    { session_id: sessionId, snoozed },
    current(f, sessionId).revision,
    principal,
  );
const unsnoozed = (f: Fixture, sessionId: string) =>
  f.store
    .events(0, undefined, 100000)
    .filter((event) => event.aggregate_id === sessionId && event.kind === 'session.unsnoozed')
    .map((event) => event.payload);

it('snoozes and unsnoozes a session for the user only', async () => {
  const f = await workbenchFixture();
  const { session } = await idleSession(f);
  expect(() => snooze(f, session.id, true, planner(f))).toThrow(
    expect.objectContaining({ code: 'permission_denied' }),
  );
  const snoozed = snooze(f, session.id);
  expect(snoozed.snoozed_at).toBe(new Date(Date.parse(snoozed.snoozed_at!)).toISOString());
  expect(f.list()[0]).toMatchObject({ id: session.id, snoozed_at: snoozed.snoozed_at });
  expect(snooze(f, session.id, false)).not.toHaveProperty('snoozed_at');
  expect(f.list()[0]).not.toHaveProperty('snoozed_at');
  expect(
    f.store
      .events(0, undefined, 100000)
      .filter((event) => event.aggregate_id === session.id)
      .map((event) => event.kind),
  ).toEqual(expect.arrayContaining(['session.snoozed', 'session.unsnoozed']));
});

it('brings a snoozed session back when its turn ends', async () => {
  const f = await workbenchFixture();
  const session = await f.create(script({ wait: 500 }, { say: 'Done' }));
  await awaitWorkspaceReady(f.control, session.workspace_id!);
  await eventually(
    () => f.turns(session.id)[0]?.state === 'running',
    () => f.control.tick(),
  );
  snooze(f, session.id);
  await eventually(
    () => f.turns(session.id)[0]?.state === 'completed',
    () => f.control.tick(),
  );
  expect(current(f, session.id)).not.toHaveProperty('snoozed_at');
  expect(unsnoozed(f, session.id)).toEqual([{ reason: 'turn_ended' }]);
});
