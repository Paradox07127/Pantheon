import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  hash,
  id,
  type Delivery,
  type Landing,
  type Review,
  type ReviewExperiment,
  type SessionTurn,
} from '@pantheon/domain';
import { FixtureAdapter } from '@pantheon/adapters';
import { user } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

it.each(['control', 'prior_findings'] as const)(
  'sends the actual %s prompt and rolls back subsequent enrollment',
  async (arm) => {
    const f = await workbenchFixture();
    const reviewer = new FixtureAdapter();
    reviewer.name = 'independent-reviewer';
    f.control.adapters.set(reviewer.name, reviewer);
    const experiment = await f.call<ReviewExperiment>('review_experiment.start', {
      project_id: f.project.id,
      label: 'Follow-up context',
    });
    const base = git(f.source, 'rev-parse', 'main');
    git(f.source, 'switch', '-c', 'work');
    const change = (content: string) => {
      writeFileSync(path.join(f.source, 'answer.txt'), content + '\n');
      git(f.source, 'commit', '-qam', content);
      return git(f.source, 'rev-parse', 'HEAD');
    };
    const before = change('41');
    const head = change('42');
    let assigned: string = arm;
    const allocated = (key: string) =>
      parseInt(hash([experiment.id, key, 1])[0]!, 16) < 8 ? 'control' : 'prior_findings';
    let suffix = 0;
    while (allocated(assigned) !== arm) assigned = arm + ++suffix;
    const work = f.store.insert<Delivery>('deliveries', {
      id: assigned,
      revision: 1,
      project_id: f.project.id,
      root: f.source,
      branch: 'work',
      target_branch: 'main',
      title: 'Update answer',
      writer: f.adapter.name,
      reviewer: reviewer.name,
      created_at: 1,
      contract: {
        version: 1,
        criteria: ['The original answer is replaced with 42'],
        revised_at: 1,
        accepted: { by: user.id, at: 1 },
      },
    });
    const previous = f.store.insert<Review>('reviews', {
      id: id(),
      revision: 1,
      project_id: f.project.id,
      delivery_id: work.id,
      delivery_contract_version: 1,
      range: { source: f.source, from_sha: base, to_sha: before },
      round: 1,
      runtimes: [reviewer.name],
      state: 'completed',
      findings: [],
      session_ids: [],
      verdicts: [{ runtime: reviewer.name, verdict: 'fail', summary: 'Value was 41', at: 1 }],
    });
    const startReview = () =>
      f.call<Promise<Review>>('review.range', {
        root: f.source,
        delivery_id: work.id,
        base: 'refs/heads/main',
        head: 'refs/heads/work',
        expected_range: { from_sha: base, to_sha: head },
        expected_contract_version: 1,
      });
    const review = await startReview();
    expect(review.workflow_experiment).toMatchObject({
      experiment_id: experiment.id,
      arm,
      previous_review_id: previous.id,
    });
    expect(review.workflow_experiment!.bytes_added > 0).toBe(arm === 'prior_findings');
    const turn = f.store
      .list<SessionTurn>('session_turns')
      .find((t) => review.session_ids.includes(t.session_id))!;
    expect(turn.input.includes('Value was 41')).toBe(arm === 'prior_findings');
    expect(turn.input).toContain('The original answer is replaced with 42');
    const settled = f.store.update<Review>(
      'reviews',
      {
        ...f.store.must<Review>('reviews', review.id),
        state: 'completed',
        verdicts: [{ runtime: reviewer.name, verdict: 'pass', summary: 'Now correct', at: 2 }],
      },
      review.revision,
    );
    const record = f.store.insert<Landing>('landings', {
      id: id(),
      revision: 1,
      project_id: f.project.id,
      root: f.source,
      branch: 'work',
      target_branch: 'main',
      state: 'landed',
      workspace_id: 'done',
      delivery_id: work.id,
      delivery_review_id: settled.id,
      source_head_sha: head,
      to_sha: head,
      delivery_contract_version: 1,
    });
    const report = f.control.projectReviewExperiments(user, f.project.id)[0]!;
    expect(report.recent).toMatchObject([
      { review_id: review.id, head_sha: head, landed_sha: record.to_sha, input_tokens: null },
    ]);
    expect(report.arms[arm]).toMatchObject({
      enrolled: 1,
      settled: 1,
      passed: 1,
      landed: 1,
      measured_tokens: 0,
    });
    expect(report.arms[arm === 'control' ? 'prior_findings' : 'control']).toMatchObject({
      enrolled: 0,
    });
    await f.call('review_experiment.stop', { experiment_id: experiment.id }, experiment.revision);
    f.store.remove('landings', record.id, record.revision);
    expect((await startReview()).workflow_experiment).toBeUndefined();
    expect(
      f.control.projectReviewExperiments(user, f.project.id)[0]?.experiment.stopped_at,
    ).toBeDefined();
  },
);
