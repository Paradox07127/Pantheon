import { expect, it, onTestFinished, vi } from 'vitest';
import type { Approval, LandingRecord, Session } from '@pantheon/domain';
import { fixture, user } from '../helpers.js';

async function statusFixture() {
  const now = vi.fn(() => 300);
  const f = await fixture({ now });
  onTestFinished(() => f.close());
  const project_id = f.project.id;
  const read = (from = 100, to = 200) =>
    f.control.projectStatusRead(user, { project_id, from, to });
  const event = (at: number, kind: string, id: string, payload: object = {}) => {
    now.mockReturnValueOnce(at);
    f.store.event(kind, { id, revision: 1 }, project_id, payload);
  };
  const request = (session_id: string, at: number, project = project_id) => {
    const approval = f.store.insert<Approval>('approvals', {
      id: `approval-${session_id}`,
      revision: 1,
      project_id: project,
      session_id,
      kind: 'permission',
      input_hash: 'hash',
      decider: 'user',
      state: 'pending',
      created_at: at,
    });
    now.mockReturnValueOnce(at);
    f.store.event('approval.requested', approval, project, approval);
    return approval;
  };
  const finish = (
    approval: Approval,
    at: number,
    fields: Partial<Approval> = { state: 'approved', decided_by: user.id },
  ) => {
    const ended = f.store.update('approvals', { ...approval, ...fields }, approval.revision);
    now.mockReturnValueOnce(at);
    f.store.event(`approval.${ended.state}`, ended, ended.project_id, ended);
    return ended;
  };
  return { ...f, project_id, read, event, request, finish };
}

it('summarizes landed attempts and ranks the five longest user waits inside the window', async () => {
  const { store, project_id, read, request, finish } = await statusFixture();
  const landing = (ended_at: number, state: LandingRecord['state'], gated: boolean) =>
    store.insert<LandingRecord>('landing_records', {
      id: String(ended_at),
      revision: 1,
      project_id,
      ended_at,
      state,
      reason: null,
      landed_sha: state === 'landed' ? 'tip' : null,
      gate_runs: Number(gated),
      first_gate_passed: gated ? true : null,
      review_rounds: gated ? 2 : 0,
      turns: 1,
      input_tokens: 0,
      output_tokens: 0,
      wall_ms: gated ? 80 : 20,
    });
  const first = landing(100, 'landed', true);
  const second = landing(199, 'blocked', false);
  landing(200, 'no_changes', false);
  request('open', 50);
  finish(request('answered-later', 130), 220);
  finish(request('across-start', 20), 160);
  finish(request('fourth', 101), 140);
  finish(request('fifth', 125), 150);
  finish(request('sixth', 150), 160);
  finish(request('agent', 0), 199, { state: 'approved', decided_by: 'session:conductor' });
  finish(request('rule', 0), 199, { state: 'approved', answered_by_rule: 'read' });
  finish(request('withdrawn', 0), 150, { state: 'void' });
  request('foreign', 50, 'another-project');
  finish(request('ended-at-start', 50), 100);
  request('opened-at-end', 200);

  const { landings, waiting } = read();
  expect(landings).toEqual({
    records: [second, first],
    landed: 1,
    blocked: 1,
    no_changes: 0,
    first_gate_pass_rate: 1,
    mean_review_rounds: 1,
    median_wall_ms: 50,
  });
  expect(waiting).toEqual({
    count: 6,
    total_ms: 304,
    longest: [
      { session_id: 'open', kind: 'permission', wait_ms: 100, open: true },
      { session_id: 'answered-later', kind: 'permission', wait_ms: 70, open: true },
      { session_id: 'across-start', kind: 'permission', wait_ms: 60, open: false },
      { session_id: 'fourth', kind: 'permission', wait_ms: 39, open: false },
      { session_id: 'fifth', kind: 'permission', wait_ms: 25, open: false },
    ],
  });
  expect(read(200, 201).landings).toMatchObject({ no_changes: 1, first_gate_pass_rate: null });
});

it('allows a project reader to read only its own project status', async () => {
  const { project, project_id, store, control } = await statusFixture();
  const other = store.insert('projects', { ...project, id: 'another-project' });
  const session = store.insert<Session>('sessions', {
    id: 'reader',
    revision: 1,
    project_id: other.id,
    runtime: 'fixture',
    state: 'open',
    turn_count: 0,
    project_setup: true,
  });
  const reader = {
    id: `session:${session.id}`,
    role: 'planner' as const,
    session_id: session.id,
    project_id: other.id,
    expires_at: store.now() + 60000,
  };
  const window = { from: 0, to: 92 * 86400000 };
  expect(
    control.projectStatusRead(reader, { project_id: other.id, ...window }).landings.records,
  ).toEqual([]);
  expect(() => control.projectStatusRead(reader, { project_id, ...window })).toThrow(
    expect.objectContaining({ code: 'permission_denied' }),
  );
});
