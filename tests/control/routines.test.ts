import { expect, it, vi } from 'vitest';
import {
  id,
  type Project,
  type Routine,
  type Session,
  type SessionTurn,
  type Timer,
} from '@pantheon/domain';
import { user } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

const minute = 60_000;
const start = new Date(2026, 3, 8, 8, 30).getTime();
const stored: Routine = {
  id: 'assigned-issues',
  name: 'Assigned issues',
  prompt: 'Review my assigned issues',
  enabled: true,
  every_ms: 30 * minute,
  saved_at: start,
};
const input = { name: stored.name, prompt: stored.prompt, enabled: true, every_minutes: 30 };

async function routinesFixture() {
  const f = await workbenchFixture();
  const project_id = f.project.id;
  const clock = vi.spyOn(f.store, 'now').mockReturnValue(start);
  const timers = () => f.store.list<Timer>('timers').filter((t) => t.state === 'pending');
  const runs = () => f.store.kindEvents(project_id, ['routine.ran']).map((e) => e.payload);
  function seed(routine: Routine = stored, due_at = start) {
    const project = f.store.must<Project>('projects', project_id);
    f.store.update(
      'projects',
      { ...project, routines: [...(project.routines ?? []), routine] },
      project.revision,
    );
    if (routine.enabled)
      f.store.insert<Timer>('timers', {
        id: id(),
        revision: 1,
        project_id,
        kind: 'routine',
        subject_id: routine.id,
        due_at,
        state: 'pending',
      });
  }
  function resident() {
    const session = f.store.insert<Session>('sessions', {
      id: id(),
      revision: 1,
      project_id,
      runtime: f.adapter.name,
      conductor: true,
      state: 'running',
      turn_count: 0,
    });
    f.call('project.resident.set', { project_id, session_id: session.id });
    return session;
  }
  function spend(session_id: string) {
    f.call('workflow.policy.set', { project_id, project_budget: { input_tokens: 10 } });
    clock.mockReturnValue(start + 1);
    const turn = f.store.insert<SessionTurn>('session_turns', {
      id: id(),
      revision: 1,
      project_id,
      session_id,
      state: 'completed',
      kind: 'send',
      delivery: 'delivered',
      input: 'Review changes',
      usage: { input_tokens: 10, output_tokens: 0 },
    });
    f.store.event('turn.completed', turn, project_id, {});
  }
  const read = () => f.control.projectRoutines(user, project_id).routines;
  return { ...f, project_id, clock, timers, runs, seed, resident, spend, read };
}

it('creates, replaces, pauses, resumes and removes a routine and its pending timer', async () => {
  const f = await routinesFixture();
  const save = (routine: Record<string, unknown>) =>
    f.call<{ routine_id: string }>('project.routine.save', { project_id: f.project_id, routine });
  const { routine_id } = save(input);
  const precheck = { argv: ['check', '--issues'], timeout_seconds: 12 };
  expect(f.timers()).toMatchObject([{ due_at: start + 30 * minute }]);
  const replacement = {
    id: routine_id,
    name: 'Morning issues',
    prompt: 'Review issues',
    at: '09:15',
    enabled: true,
    precheck,
  };
  expect(save(replacement)).toEqual({ routine_id });
  expect(f.timers()).toMatchObject([{ due_at: start + 45 * minute }]);
  expect(f.read()).toEqual([
    { ...replacement, state: 'no_resident', next_at: start + 45 * minute, last_run: null },
  ]);
  save({ ...replacement, enabled: false });
  expect(f.timers()).toEqual([]);
  expect(f.read()[0]).toMatchObject({ enabled: false, state: 'paused', next_at: null });
  save(replacement);
  f.call('project.routine.remove', { project_id: f.project_id, routine_id });
  expect(f.timers()).toEqual([]);
  expect(f.read()).toEqual([]);
});

it('runs now through the precheck without moving the timer', async () => {
  const f = await routinesFixture();
  f.seed(
    { ...stored, precheck: { argv: [process.execPath, '-e', 'process.exit(1)'] } },
    start + minute,
  );
  f.resident();
  f.call('project.routine.run', { project_id: f.project_id, routine_id: stored.id });
  await Promise.all(f.control['ctx'].completions);
  expect(f.runs()).toEqual([
    { routine_id: stored.id, outcome: 'skipped', reason: 'precheck', exit_code: 1 },
  ]);
  expect(f.timers()).toMatchObject([{ due_at: start + minute }]);
});
