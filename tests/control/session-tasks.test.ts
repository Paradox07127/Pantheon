import { expect, it, vi } from 'vitest';
import type { AgentEvent, Session } from '@pantheon/domain';
import { settle, user } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;
/** An agent event as a runtime emits it; the test numbers them in order. */
type Emitted = AgentEvent extends infer E
  ? E extends unknown
    ? Omit<E, 'provider_sequence'>
    : never
  : never;
type Recorded = { at: number; event: Emitted };

const explorer = {
  id: 'explore-repo',
  kind: 'agent' as const,
  tool_call_id: 'call-explore',
  description: 'Explore the repository',
  agent_type: 'Explore',
  background: false,
  started_at: 1_000,
};

const started: Emitted = { kind: 'task.started', key: 'started', task: explorer };

async function openSession() {
  const f = await workbenchFixture();
  const session = await f.create('Look around the repository');
  await settle(f, session);
  return { f, session };
}

/** Records the runtime events of the session at the given store times. */
function record(f: Fixture, sessionId: string, events: Recorded[]) {
  const now = vi.spyOn(f.store, 'now');
  for (const [index, { at, event }] of events.entries()) {
    now.mockReturnValue(at);
    f.store.event(
      `agent.${event.kind}`,
      f.store.must<Session>('sessions', sessionId),
      f.store.must<Session>('sessions', sessionId).project_id,
      { ...event, provider_sequence: index + 1 },
    );
  }
  now.mockRestore();
}

it('reads the tasks at the sequence of the newest event of the session', async () => {
  const { f, session } = await openSession();
  record(f, session.id, [{ at: 1_000, event: started }]);
  const newest = f.store.db
    .prepare('SELECT max(sequence) AS sequence FROM events WHERE aggregate_id=?')
    .get(session.id) as { sequence: number };
  expect(f.control.sessionTasks(user, session.id).cursor).toBe(newest.sequence);
});
