import { expect, it } from 'vitest';
import type { LandingRecord, SettingProposal } from '@pantheon/domain';
import { user } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

async function settingProposal(state: SettingProposal['state']) {
  const f = await workbenchFixture();
  const proposal = f.store.insert<SettingProposal>('setting_change_proposals', {
    id: 'proposal',
    project_id: f.project.id,
    revision: 1,
    session_id: 'conductor',
    command: 'workflow.policy.set',
    input: {},
    reason: 'Reduce usage',
    before: {},
    state,
    created_at: 0,
    decided_at: 30,
  });
  return { f, proposal };
}

it('compares the nearest landings on either side of the approval', async () => {
  const { f, proposal } = await settingProposal('approved');
  for (const [i, ended_at] of [10, 20, 40, 50, 60].entries())
    f.store.insert<LandingRecord>('landing_records', {
      id: String(i),
      revision: 1,
      project_id: f.project.id,
      session_id: String(i),
      state: i === 2 ? 'blocked' : i === 3 ? 'no_changes' : 'landed',
      reason: null,
      landed_sha: 'commit',
      ended_at,
      gate_runs: 1,
      first_gate_passed: i >= 1 && i <= 3,
      review_rounds: i,
      turns: 1,
      input_tokens: i * 9,
      output_tokens: i,
      wall_ms: i * 20,
    });
  const compare = (count: number) =>
    f.control.projectLandingsCompare(user, f.project.id, proposal.id, count);
  expect(compare(2)).toEqual({
    before: {
      count: 2,
      landed: 2,
      blocked: 0,
      no_changes: 0,
      first_gate_pass_rate: 0.5,
      mean_review_rounds: 0.5,
      median_wall_ms: 10,
      mean_tokens: 5,
    },
    after: {
      count: 2,
      landed: 0,
      blocked: 1,
      no_changes: 1,
      first_gate_pass_rate: 1,
      mean_review_rounds: 2.5,
      median_wall_ms: 50,
      mean_tokens: 25,
    },
  });
  expect(compare(5)).toMatchObject({
    before: { count: 2 },
    after: { count: 3, median_wall_ms: 60 },
  });
  expect(
    f.control
      .projectLandingsRead(user, { project_id: f.project.id, from: 20, to: 50, limit: 2 })
      .landings.map((r) => r.ended_at),
  ).toEqual([50, 40]);

  f.store.insert<LandingRecord>('landing_records', {
    id: 'renamed-target',
    revision: 1,
    project_id: f.project.id,
    branch: 'feature',
    state: 'blocked',
    reason: 'target_branch_changed',
    landed_sha: null,
    ended_at: 29,
    gate_runs: 0,
    first_gate_passed: null,
    review_rounds: null,
    turns: 0,
    input_tokens: 0,
    output_tokens: 0,
    wall_ms: null,
  });
  expect(compare(2).before).toMatchObject({ count: 2, mean_review_rounds: 1 });
  expect(compare(1).before).toMatchObject({ count: 1, mean_review_rounds: null });
});
