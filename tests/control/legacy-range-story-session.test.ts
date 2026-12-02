import { afterEach, expect, it, vi } from 'vitest';
import type { Session, SessionTurn } from '@pantheon/domain';
import { fixture } from '../helpers.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0)) await close();
});

/** A range story session row as an older version stored it, with one queued first turn. */
async function legacySession(state: Session['state']) {
  const f = await fixture();
  cleanups.push(() => f.close());
  const session = f.store.insert<Session>('sessions', {
    id: 'legacy-story',
    revision: 1,
    project_id: f.project.id,
    runtime: f.adapter.name,
    state,
    turn_count: 1,
    range_story: { story_id: 'old-story' },
  });
  const turn = f.store.insert<SessionTurn>('session_turns', {
    id: 'legacy-story-turn',
    revision: 1,
    project_id: f.project.id,
    session_id: session.id,
    input: 'Explain the last month of commits',
    kind: 'send',
    delivery: 'pending',
    state: 'queued',
  });
  return { f, session, turn };
}

it('closes a stored range story session that never started on restart without starting its turn', async () => {
  const { f, session, turn } = await legacySession('running');
  f.store.enqueue('session.turn', { turn_id: turn.id });
  const start = vi.spyOn(f.adapter, 'start');
  const resume = vi.spyOn(f.adapter, 'resume');
  await f.control.recover();
  for (let i = 0; i < 3; i++) await f.control.tick();
  expect(f.store.must<Session>('sessions', session.id).state).toBe('closed');
  expect(f.store.must<SessionTurn>('session_turns', turn.id).state).toBe('failed');
  expect(start).not.toHaveBeenCalled();
  expect(resume).not.toHaveBeenCalled();
});

it('fails queued turns an older version queued from a lead or to continue a session on restart', async () => {
  const f = await fixture();
  cleanups.push(() => f.close());
  const session = f.store.insert<Session>('sessions', {
    id: 'older-session',
    revision: 1,
    project_id: f.project.id,
    runtime: f.adapter.name,
    state: 'open',
    turn_count: 2,
  });
  const queued = (['lead', 'continuation'] as const).map((origin) =>
    f.store.insert<SessionTurn>('session_turns', {
      id: `${origin}-turn`,
      revision: 1,
      project_id: f.project.id,
      session_id: session.id,
      input: 'Carry on with the plan',
      kind: 'send',
      delivery: 'pending',
      state: 'queued',
      origin,
    }),
  );
  await f.control.recover();
  for (const turn of queued)
    expect(f.store.must<SessionTurn>('session_turns', turn.id).state).toBe('failed');
});
