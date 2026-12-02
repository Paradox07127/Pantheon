import { expect, it } from 'vitest';
import type { Approval, Principal, Session } from '@pantheon/domain';
import { eventually, settle, user } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

const current = (f: Fixture, id: string) => f.store.must<Session>('sessions', id);

/** Two idle sessions of the project. */
async function opened(f: Fixture) {
  const first = await f.create('Plan the export feature');
  await settle(f, first);
  const worker = await f.create();
  await settle(f, worker);
  return { first, worker };
}

const merged = (f: Fixture, sessionId: string) =>
  f.store.event('session.merged', current(f, sessionId), f.project.id, {
    branch: 'pantheon/export',
    to_sha: 'a'.repeat(40),
  });

/** Waits until the clock has moved past at, so the next event falls after it. */
const after = (f: Fixture, at: number) => eventually(() => f.store.now() > at);

it('lists a merge and a new permission request after the cursor with their refs, and neither once seen', async () => {
  const f = await workbenchFixture();
  const { first, worker } = await opened(f);
  const seen = f.call<{ project_id: string; at: number }>('project.seen', {
    project_id: f.project.id,
  });
  await after(f, seen.at);
  merged(f, worker.id);
  f.store.insert<Approval>('approvals', {
    id: 'approval-bash',
    revision: 1,
    project_id: f.project.id,
    kind: 'permission',
    session_id: first.id,
    request_id: 'request-bash',
    tool: 'Bash',
    input_hash: 'hash',
    decider: 'user',
    state: 'pending',
    created_at: f.store.now(),
  });

  const brief = f.control.projectBrief(user, f.project.id);
  const needs = f.control.needsYou(user, f.project.id).items;
  expect(brief.since).toBe(seen.at);
  expect(needs.map((item) => item.reason)).toEqual(['permission_requested']);
  expect(brief.items).toEqual([
    {
      kind: 'decisions',
      ref: { kind: 'approval', id: 'approval-bash' },
      count: 1,
      new: 1,
      top: needs[0],
    },
    expect.objectContaining({ kind: 'merge', ref: { kind: 'merge', id: worker.id } }),
  ]);

  f.call('project.seen', { project_id: f.project.id });
  expect(f.control.projectBrief(user, f.project.id).items).toEqual([]);
});

it('refuses a principal without access to the project', async () => {
  const f = await workbenchFixture();
  const stranger: Principal = { id: 'planner', role: 'planner', project_id: 'other-project' };
  expect(() => f.control.projectBrief(stranger, f.project.id)).toThrow(
    expect.objectContaining({ code: 'permission_denied' }),
  );
  expect(() => f.call('project.seen', { project_id: f.project.id }, null, stranger)).toThrow(
    expect.objectContaining({ code: 'permission_denied' }),
  );
});
