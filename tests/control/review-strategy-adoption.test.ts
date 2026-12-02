import { expect, it } from 'vitest';
import {
  id,
  type Review,
  type ReviewStrategyAdoption,
  type Session,
  type SessionTurn,
} from '@pantheon/domain';
import { recordReviewInput } from '../../packages/control/dist/review-strategy-adoption.js';
import {
  priorFindingsImplementationHash,
  reviewPromptHash,
} from '../../packages/control/dist/review-strategy-context.js';
import { workbenchFixture } from './workbench-fixture.js';

it('rolls back a reserved review before native dispatch even without a provider', async () => {
  const f = await workbenchFixture();
  const ctx = f.control['ctx'];
  const project_id = f.project.id;
  const adoption = f.store.insert<ReviewStrategyAdoption>('review_strategy_adoptions', {
    id: id(),
    revision: 1,
    project_id,
    root: f.source,
    evidence_id: id(),
    evidence_revision: 1,
    candidate_id: 'trial',
    release_id: 'provisional',
    runtime: 'fixture',
    adapter_version: '1',
    model: 'fixture-model',
    effort: 'medium',
    implementation_hash: priorFindingsImplementationHash,
    adopted_at: f.store.now(),
    expires_at: f.store.now() + 60000,
    adopted_by: 'local-user',
    max_uses: 2,
    used_count: 1,
    status: 'active',
  });
  const base = 'Review unchanged patch instructions.';
  const augmentation = 'Prior evidence – 检查\n\n';
  const proposed = augmentation + base;
  const reviewId = id(),
    sessionId = id();
  const review = f.store.insert<Review>('reviews', {
    id: reviewId,
    revision: 1,
    project_id,
    delivery_id: id(),
    round: 2,
    delivery_contract_version: 1,
    runtimes: [adoption.runtime],
    state: 'running',
    session_ids: [sessionId],
    findings: [],
    input_hash: ctx.files.put(Buffer.from(proposed)).hash,
    workflow_strategy: {
      adoption_id: adoption.id,
      evidence_id: adoption.evidence_id,
      candidate_id: 'trial',
      release_id: 'provisional',
      previous_review_id: id(),
      implementation_hash: priorFindingsImplementationHash,
      evidence_hash: reviewPromptHash(augmentation),
      prepared_prompt_hash: reviewPromptHash(proposed),
      base_prompt_hash: reviewPromptHash(base),
      bytes_added: Buffer.byteLength(augmentation),
      state: 'reserved',
    },
  });
  const session = f.store.insert<Session>('sessions', {
    id: sessionId,
    revision: 1,
    project_id,
    runtime: adoption.runtime,
    review_id: reviewId,
    state: 'running',
    turn_count: 1,
    requested_model: adoption.model,
    requested_effort: 'medium',
  });
  const turn = f.store.insert<SessionTurn>('session_turns', {
    id: id(),
    revision: 1,
    project_id,
    session_id: sessionId,
    input: proposed,
    kind: 'send',
    delivery: 'pending',
    state: 'running',
  });
  expect(() => f.call('review_strategy.revoke', { adoption_id: adoption.id }, 99)).toThrow();
  const revoked = f.call<ReviewStrategyAdoption>(
    'review_strategy.revoke',
    { adoption_id: adoption.id },
    adoption.revision,
  );
  expect(revoked).toMatchObject({ id: adoption.id, status: 'revoked', used_count: 1 });
  const handle = {
    platform_session_id: sessionId,
    native_session_id: 'native-review',
    adapter_version: '1',
    device_id: 'local',
  };
  const outbound = recordReviewInput(
    ctx,
    session,
    turn.id,
    handle,
    proposed,
    undefined,
    'Context marker',
  );
  expect(outbound).toBe(base + '\n\nContext marker');
  const persisted = f.store.must<SessionTurn>('session_turns', turn.id);
  expect(persisted).toMatchObject({
    input: base,
    dispatched_prompt_hash: reviewPromptHash(outbound),
  });
  const updated = f.store.must<Review>('reviews', review.id);
  expect(updated).toMatchObject({
    input_hash: reviewPromptHash(base),
    workflow_strategy: {
      state: 'skipped',
      reason: 'review_strategy_revoked',
      dispatched_prompt_hash: reviewPromptHash(outbound),
    },
  });
  expect(ctx.files.valid(updated.input_hash!)).toBe(true);
  expect(recordReviewInput(ctx, session, turn.id, handle, base, undefined, 'Context marker')).toBe(
    outbound,
  );
  expect(f.store.must<Review>('reviews', review.id).revision).toBe(updated.revision);
});
