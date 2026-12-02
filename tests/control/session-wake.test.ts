import { expect, it } from 'vitest';
import { type Session } from '@pantheon/domain';
import type { ControlContext } from '../../packages/control/dist/context.js';
import { notifySession } from '../../packages/control/dist/session-wake.js';
import { settle } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

const ctxOf = (f: Fixture) => (f.control as unknown as { ctx: ControlContext }).ctx;
const planRows = (f: Fixture) =>
  (f.store.db.prepare('SELECT COUNT(*) AS n FROM board_plans').get() as { n: number }).n;
const sessionOf = (f: Fixture, sessionId: string) => f.store.must<Session>('sessions', sessionId);

it('starts a turn of its own on an idle session without a plan', async () => {
  const f = await workbenchFixture();
  const session = await f.create('Rename the answer file');
  await settle(f, session);
  const before = f.turns(session.id).length;

  const turn = notifySession(ctxOf(f), session.id, 'The review found two issues.', 'cause-1')!;

  expect(turn).toMatchObject({ origin: 'notice', input: 'The review found two issues.' });
  expect(f.turns(session.id)).toHaveLength(before + 1);
  expect(sessionOf(f, session.id).state).toBe('running');
  const jobs = f.store.db.prepare("SELECT payload FROM outbox WHERE kind='session.turn'").all() as {
    payload: string;
  }[];
  expect(jobs.some((job) => JSON.parse(job.payload).turn_id === turn.id)).toBe(true);
  expect(planRows(f)).toBe(0);
});

it('folds a second text into the queued turn of a running session', async () => {
  const f = await workbenchFixture({ delay: 3000 });
  const session = await f.create('Rename the answer file');
  expect(sessionOf(f, session.id).state).toBe('running');
  const before = f.turns(session.id).length;

  const first = notifySession(ctxOf(f), session.id, 'The review found two issues.', 'cause-1')!;
  const second = notifySession(ctxOf(f), session.id, 'The worker finished its turn.', 'cause-2')!;

  expect(first).toMatchObject({ origin: 'notice', state: 'queued', delivery: 'pending' });
  expect(second.id).toBe(first.id);
  const turns = f.turns(session.id);
  expect(turns).toHaveLength(before + 1);
  expect(turns.find((turn) => turn.id === first.id)!.input).toBe(
    'The review found two issues.\n\nThe worker finished its turn.',
  );
  expect(planRows(f)).toBe(0);
});
