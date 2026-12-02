import { expect, it, vi } from 'vitest';
import type { Session, SessionTurn } from '@pantheon/domain';
import { settle, user } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;
const current = (f: Fixture, id: string) => f.store.must<Session>('sessions', id);
const row = (f: Fixture, turn: SessionTurn) => f.store.must<SessionTurn>('session_turns', turn.id);
const compact = (f: Fixture, id: string, instructions?: string) =>
  f.call<SessionTurn>('session.compact', { session_id: id, instructions }, current(f, id).revision);

it('records manual compaction as a maintenance turn, counts it once and retains a timed trace turn', async () => {
  const f = await workbenchFixture();
  const session = await f.create('Initial work');
  await settle(f, session);
  const send = vi.spyOn(f.adapter, 'send');
  const turn = compact(f, session.id, 'Keep the plan');
  expect(turn).toMatchObject({ origin: 'compaction', input: 'Keep the plan' });
  expect(current(f, session.id).state).toBe('running');
  await settle(f, session);
  expect(send).toHaveBeenCalledWith(expect.anything(), {
    turn_id: turn.id,
    input: 'Keep the plan',
    compact: true,
  });
  expect(row(f, turn).state).toBe('completed');
  expect(f.list().find((s) => s.id === session.id)?.compaction_count).toBe(1);
  expect(
    f.store.kindEvents(f.project.id, ['agent.context.compacted']).map((event) => event.payload),
  ).toEqual([expect.objectContaining({ trigger: 'manual' })]);
  const userInputs = f
    .turns(session.id)
    .filter((t) => !t.origin)
    .map((t) => t.input);
  expect(userInputs).toEqual(['Initial work']);
  const trace = await f.control.sessionTrace(user, f.project.id, session.id, turn.id);
  expect(trace.spans).toContainEqual(
    expect.objectContaining({
      id: turn.id,
      kind: 'turn',
      status: 'ok',
      start: expect.any(Number),
      end: expect.any(Number),
    }),
  );
});

it('refuses non-user callers and runtimes without manual compaction', async () => {
  const f = await workbenchFixture();
  const session = await f.create();
  await settle(f, session);
  expect(() =>
    f.call('session.compact', { session_id: session.id }, current(f, session.id).revision, {
      id: 'writer',
      role: 'writer',
    }),
  ).toThrow(expect.objectContaining({ code: 'permission_denied' }));
  f.adapter.report.capabilities.manual_compaction = {
    status: 'unsupported',
    evidence: 'Fixture refusal',
  };
  expect(() => compact(f, session.id)).toThrow(
    expect.objectContaining({ code: 'unsupported_capability' }),
  );
  expect(f.turns(session.id)).toHaveLength(1);
});
