import { expect, it, vi } from 'vitest';
import { id, type Project, type Session } from '@pantheon/domain';
import { setResidentInstructions } from '../../packages/control/dist/resident.js';
import { notifySession } from '../../packages/control/dist/session-wake.js';
import { user } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';
type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

function session(f: Fixture, fields: Partial<Session> = {}) {
  return f.store.insert<Session>('sessions', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    runtime: f.adapter.name,
    state: 'open',
    turn_count: 0,
    conductor: true,
    ...fields,
  });
}

function mark(f: Fixture, main: Session) {
  f.call('project.resident.set', { project_id: f.project.id, session_id: main.id });
  return f.store.must<Project>('projects', f.project.id).resident;
}

it('registers an existing conductor, preserves its start on reselection, and clears it', async () => {
  const f = await workbenchFixture();
  const main = session(f);
  const set = (session_id: string | null) =>
    f.call('project.resident.set', { project_id: f.project.id, session_id });
  const stored = () => f.store.must<Project>('projects', f.project.id).resident;
  const since = f.store.now();
  const clock = vi.spyOn(f.store, 'now').mockReturnValue(since);

  const revision = () => f.store.must<Project>('projects', f.project.id).revision;
  const events = () => f.store.kindEvents(f.project.id, ['project.resident_set']);
  expect(set(main.id)).toEqual({});
  expect(stored()).toEqual({ session_id: main.id, since });
  const marked = revision();
  const setInstructions = (instructions: string) =>
    setResidentInstructions(
      f.control['ctx'],
      f.store.must<Project>('projects', f.project.id),
      instructions,
      'test',
    );
  setInstructions('Keep track of assigned issues.');
  clock.mockReturnValue(since + 1);
  const edited = revision();
  expect(set(main.id)).toEqual({});
  expect(stored()?.since).toBe(since);
  expect(revision()).toBe(edited);
  expect(stored()?.instructions).toBe('Keep track of assigned issues.');
  const other = session(f);
  set(other.id);
  expect(f.control.projectResident(user, f.project.id).instructions).toBeNull();
  const switched = revision();
  setInstructions('Watch incoming reviews.');
  expect(set(null)).toEqual({});
  expect(stored()).toBeUndefined();
  const cleared = revision();
  expect(set(null)).toEqual({});
  expect(revision()).toBe(cleared);
  expect(events().map((e) => [e.payload, e.aggregate_revision])).toEqual([
    [{ session_id: main.id }, marked],
    [{ session_id: other.id }, switched],
    [{ session_id: null }, cleared],
  ]);
});

it('reads the latest twenty wakes of the resident in reverse order with turn previews', async () => {
  const f = await workbenchFixture();
  const main = session(f);
  const other = session(f);
  mark(f, main);
  const input = 'Review the parser changes. '.repeat(10);
  const turn = notifySession(f.control['ctx'], main.id, input, 'review')!;
  const expected = [];
  for (let i = 0; i < 22; i++) {
    const cause = `review update ${i}`;
    if (i % 2 === 0) {
      const event = f.store.event('resident.woken', main, f.project.id, {
        session_id: main.id,
        turn_id: turn.id,
        cause,
      });
      expected.push({
        at: event.created_at,
        kind: 'woken',
        cause,
        turn_id: turn.id,
        preview: input.slice(0, 200),
      });
    } else {
      const event = f.store.event('resident.wake_skipped', main, f.project.id, {
        session_id: main.id,
        reason: 'not_accepting',
        cause,
      });
      expected.push({ at: event.created_at, kind: 'skipped', cause, reason: 'not_accepting' });
    }
  }
  f.store.event('resident.woken', other, f.project.id, {
    session_id: other.id,
    turn_id: id(),
    cause: 'other review',
  });
  expect(f.control.projectResident(user, f.project.id).wakes).toEqual(
    expected.reverse().slice(0, 20),
  );
});
