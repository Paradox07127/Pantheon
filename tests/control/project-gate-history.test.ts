import { expect, it, vi } from 'vitest';
import type { Landing, LandingItem, Project, Session } from '@pantheon/domain';
import { user } from '../helpers.js';
import { workbenchFixture, idleSession } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

function recordGateRun(
  f: Fixture,
  session: Session,
  at: number,
  results: NonNullable<LandingItem['gate_results']> = [
    { name: 'check', argv: ['true'], exit_code: 0, duration_ms: 50, timed_out: false, output: '' },
  ],
) {
  vi.spyOn(f.store, 'now').mockReturnValue(at);
  return f.store.event('session.gate_checked', session, session.project_id, {
    workspace_id: session.workspace_id,
    commit: 'c'.repeat(40),
    check_spec_hash: 'spec',
    results,
  });
}

it('merges session runs newest first with listed titles and one project event read', async () => {
  const f = await workbenchFixture();
  const { session: first } = await idleSession(f, 'Check the first session'),
    { session: second } = await idleSession(f, 'Check the second session');
  const at = Date.parse('2026-01-01T12:00:00Z');
  const now = vi.spyOn(f.store, 'now').mockReturnValue(at);
  const firstStart = f.store.event('session.gate_started', first, f.project.id, {});
  now.mockReturnValue(at + 10);
  const secondStart = f.store.event('session.gate_started', second, f.project.id, {});
  const oldest = recordGateRun(f, second, at + 100),
    middle = recordGateRun(f, first, at + 200),
    newest = recordGateRun(f, second, at + 300);
  const expected = [
    ...f.control.sessionGatesHistory(user, first.id).runs,
    ...f.control.sessionGatesHistory(user, second.id).runs,
  ].sort((a, b) => b.finished_at.localeCompare(a.finished_at));
  const titles = new Map(f.list().map((session) => [session.id, session.title]));
  const readEvents = vi.spyOn(f.store, 'kindEvents'),
    cursor = f.store.cursor();

  const { runs } = f.control.projectGatesHistory(user, f.project.id);
  expect(runs.map((run) => run.run_id)).toEqual([
    newest.event_id,
    middle.event_id,
    oldest.event_id,
  ]);
  expect(runs.map((run) => run.session_id)).toEqual([second.id, first.id, second.id]);
  expect(runs.map((run) => run.session_title)).toEqual([
    titles.get(second.id),
    titles.get(first.id),
    titles.get(second.id),
  ]);
  expect(runs.map(({ session_id, session_title, first, ...run }) => run)).toEqual(expected);
  expect(runs.map((run) => run.started_at)).toEqual([
    new Date(newest.created_at - 50).toISOString(),
    new Date(firstStart.created_at).toISOString(),
    new Date(secondStart.created_at).toISOString(),
  ]);
  expect(readEvents).toHaveBeenCalledExactlyOnceWith(f.project.id, [
    'session.gate_checked',
    'session.gate_started',
  ]);
  expect(f.store.cursor()).toBe(cursor);
});

it('refuses access to another project principal', async () => {
  const f = await workbenchFixture();
  const otherProject = f.store.insert<Project>('projects', { ...f.project, id: 'other-project' });
  const session = f.store.insert<Session>('sessions', {
    id: 'other-session',
    revision: 1,
    project_id: otherProject.id,
    runtime: f.adapter.name,
    state: 'open',
    turn_count: 0,
    project_setup: true,
  });
  const otherPrincipal = {
    id: `session:${session.id}`,
    role: 'planner' as const,
    project_id: otherProject.id,
    session_id: session.id,
    expires_at: f.store.now() + 60000,
  };
  expect(f.control.projectGatesHistory(otherPrincipal, otherProject.id)).toEqual({ runs: [] });
  expect(() => f.control.projectGatesHistory(otherPrincipal, f.project.id)).toThrow(
    expect.objectContaining({ code: 'permission_denied' }),
  );
});

function insertLanding(f: Fixture, over: Partial<Landing> & { id: string }) {
  return f.store.insert<Landing>('landings', {
    revision: 1,
    project_id: f.project.id,
    root: f.source,
    branch: 'docs/refund-api',
    target_branch: 'main',
    workspace_id: `workspace-${over.id}`,
    state: 'landed',
    ...over,
  });
}

it('lists the gate run of a finished branch landing by its branch, among session runs by finish time', async () => {
  const f = await workbenchFixture();
  const { session } = await idleSession(f, 'Check the project');
  const at = Date.parse('2026-01-01T12:00:00Z');
  const older = recordGateRun(f, session, at + 100),
    newer = recordGateRun(f, session, at + 400);
  insertLanding(f, {
    id: 'docs-landing',
    to_sha: 'd'.repeat(40),
    started_at: at + 150,
    finished_at: at + 300,
    gate_started_at: at + 150,
    gate_finished_at: at + 300,
    gate_results: [
      {
        name: 'build',
        argv: ['pnpm', 'build'],
        exit_code: 0,
        duration_ms: 120,
        timed_out: false,
        output: 'built',
      },
      {
        name: 'test',
        argv: ['pnpm', 'test'],
        state: 'failed',
        exit_code: 1,
        duration_ms: 30,
        timed_out: false,
        output: 'failed',
        tests: { passed: 3, failed: 1, skipped: 0 },
      },
    ],
  });

  const { runs } = f.control.projectGatesHistory(user, f.project.id);
  expect(runs.map((run) => run.run_id)).toEqual([newer.event_id, 'docs-landing', older.event_id]);
  expect(runs[1]).toEqual({
    run_id: 'docs-landing',
    first: true,
    landing_id: 'docs-landing',
    branch: 'docs/refund-api',
    commit: 'd'.repeat(40),
    started_at: new Date(at + 150).toISOString(),
    finished_at: new Date(at + 300).toISOString(),
    results: [
      {
        name: 'build',
        command: ['pnpm', 'build'],
        exit_code: 0,
        timed_out: false,
        duration_ms: 120,
      },
      {
        name: 'test',
        command: ['pnpm', 'test'],
        state: 'failed',
        exit_code: 1,
        timed_out: false,
        duration_ms: 30,
        tests: { passed: 3, failed: 1, skipped: 0 },
      },
    ],
  });
  expect(runs[0]).toEqual(expect.objectContaining({ session_id: session.id }));
  expect(runs[0]).not.toHaveProperty('landing_id');
});
