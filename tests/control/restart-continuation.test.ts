import { expect, it } from 'vitest';
import type { Session, SessionTurn } from '@pantheon/domain';
import { settle } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

const current = (f: Fixture, sessionId: string) => f.store.must<Session>('sessions', sessionId);

it('delivers a message queued behind an exited process after a restart instead of reconciling', async () => {
  const f = await workbenchFixture();
  const session = await f.create();
  await settle(f, session);
  // The adapter dropped the identity of its process once the process group was empty.
  const exited = current(f, session.id);
  f.store.update('sessions', { ...exited, process_identity: undefined }, exited.revision);
  expect(current(f, session.id).native_id).toBeDefined();
  const turn = f.call<SessionTurn>(
    'session.send',
    { session_id: session.id, input: 'Go on' },
    current(f, session.id).revision,
  );
  await f.restart(() => undefined);
  expect(current(f, session.id).state).toBe('running');
  await settle(f, session);
  expect(f.store.must<SessionTurn>('session_turns', turn.id)).toMatchObject({
    state: 'completed',
    delivery: 'delivered',
  });
});
