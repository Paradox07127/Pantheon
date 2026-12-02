import {
  DomainError,
  id,
  requireThat,
  type Delivery,
  type EffortLevel,
  type Principal,
  type Project,
  type Review,
  type ReviewExperiment,
  type ReviewStrategyAdoption,
  type ReviewStrategyEvidence,
  type ReviewStrategyUse,
  type Session,
  type SessionHandle,
  type SessionTurn,
} from '@pantheon/domain';
import { inputSchemas } from '@pantheon/protocol';
import {
  insert,
  projectAccess,
  revision,
  userOnly,
  type ControlContext,
  type Handlers,
} from './context.js';
import {
  priorFindingsContext,
  priorFindingsImplementationHash,
  reviewPromptHash,
} from './review-strategy-context.js';
import { requireEligibleReviewStrategy } from './review-strategy-evidence.js';
import { sessionDefaults } from './user-config.js';
import { projectBudgetBlock } from './workflow-policy.js';

const maxDuration = 7 * 24 * 60 * 60 * 1000;

export function reviewerSettings(
  ctx: ControlContext,
  project: Project,
  name: string,
  choice?: { model?: string; effort?: EffortLevel },
) {
  const settings = sessionDefaults(ctx, project);
  const defaults = [settings?.reviewer, settings?.fallbacks?.reviewer, settings].find(
    (candidate) => candidate?.runtime === name,
  );
  return {
    model: choice?.model ?? defaults?.model,
    effort: choice?.model !== undefined ? choice.effort : (choice?.effort ?? defaults?.effort),
  };
}

function evidenceFor(ctx: ControlContext, row: ReviewStrategyAdoption) {
  const proof = requireEligibleReviewStrategy(ctx, row.project_id, row.evidence_id);
  requireThat(
    proof.revision === row.evidence_revision &&
      proof.implementation_hash === row.implementation_hash &&
      proof.implementation_hash === priorFindingsImplementationHash &&
      proof.root === row.root &&
      proof.candidate_id === row.candidate_id &&
      proof.release_id === row.release_id,
    'review_strategy_evidence_changed',
    'The verified evidence or strategy implementation changed.',
  );
  return proof;
}

function requireReviewerSettings(
  ctx: ControlContext,
  project: Project,
  proof: ReviewStrategyEvidence,
) {
  const choices = reviewerSettings(ctx, project, proof.runtime);
  requireThat(
    choices.model === proof.model &&
      choices.effort === proof.effort &&
      ctx.adapters.get(proof.runtime)?.report.version === proof.adapter_version,
    'review_strategy_runtime_changed',
    'The reviewer model, effort or adapter version differs from the validated scope.',
  );
}

function status(
  ctx: ControlContext,
  row: ReviewStrategyAdoption,
): Pick<ReviewStrategyAdoption, 'status' | 'reason'> {
  if (row.revoked_at !== undefined || row.status === 'revoked') return { status: 'revoked' };
  if (row.expires_at <= ctx.store.now()) return { status: 'expired' };
  if (row.used_count >= row.max_uses) return { status: 'exhausted' };
  if (row.status === 'invalid') return { status: 'invalid', reason: row.reason };
  try {
    const proof = evidenceFor(ctx, row);
    requireReviewerSettings(ctx, ctx.store.must<Project>('projects', row.project_id), proof);
    return { status: 'active' };
  } catch (error) {
    return {
      status: 'invalid',
      reason: error instanceof DomainError ? error.code : 'rsi_evidence_unavailable',
    };
  }
}

function rows(ctx: ControlContext, projectId: string): ReviewStrategyAdoption[] {
  return ctx.store
    .statement(
      "SELECT data FROM review_strategy_adoptions WHERE data->>'$.project_id'=? ORDER BY rowid DESC",
    )
    .all(projectId)
    .map(({ data }) => JSON.parse(String(data)) as ReviewStrategyAdoption);
}

export function hasActiveReviewStrategy(ctx: ControlContext, projectId: string) {
  return rows(ctx, projectId).some(
    (row) =>
      row.status === 'active' && row.expires_at > ctx.store.now() && row.used_count < row.max_uses,
  );
}

export function projectReviewStrategyAdoptions(ctx: ControlContext, projectId: string) {
  const uses = ctx.store.statement(
    "SELECT data FROM reviews WHERE data->>'$.workflow_strategy.adoption_id'=? AND data->>'$.project_id'=? ORDER BY rowid DESC LIMIT 12",
  );
  return rows(ctx, projectId).map((row): ReviewStrategyAdoption => ({
    ...row,
    ...status(ctx, row),
    recent_uses: uses.all(row.id, projectId).flatMap(({ data }) => {
      const review = JSON.parse(String(data)) as Review;
      const use = review.workflow_strategy;
      return use && review.delivery_id && review.range
        ? [
            {
              review_id: review.id,
              delivery_id: review.delivery_id,
              head_sha: review.range.to_sha,
              at: review.started_at ?? row.adopted_at,
              state: use.state,
              ...(use.reason && { reason: use.reason }),
            },
          ]
        : [];
    }),
  }));
}

function direct(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
  action: string,
  from?: string,
) {
  userOnly(p);
  requireThat(!from, 'permission_denied', 'A direct user must manage strategy adoption.');
  projectAccess(ctx, p, projectId, action);
  const project = ctx.store.must<Project>('projects', projectId);
  requireThat(project.removed_at === undefined, 'not_found', 'Project was removed.');
  return project;
}

export const reviewStrategyAdoptionHandlers: Handlers = {
  'review_strategy.adopt': (ctx, p, c) => {
    const input = inputSchemas['review_strategy.adopt'].parse(c.input);
    const project = direct(ctx, p, input.project_id, c.type, c.from_session_id);
    const proof = requireEligibleReviewStrategy(ctx, project.id, input.evidence_id);
    revision(ctx, c, proof);
    requireThat(
      proof.implementation_hash === priorFindingsImplementationHash,
      'review_strategy_implementation_changed',
      'The running strategy implementation differs from the validated version.',
    );
    requireReviewerSettings(ctx, project, proof);
    const now = ctx.store.now();
    requireThat(
      input.expires_at > now && input.expires_at <= Math.min(now + maxDuration, proof.expires_at),
      'invalid_input',
      'Choose a future expiry within seven days and within the verified evidence period.',
    );
    requireThat(
      !ctx.store
        .list<ReviewExperiment>('review_experiments')
        .some((row) => row.project_id === project.id && row.stopped_at === undefined),
      'resource_busy',
      'Stop the active project review experiment before adopting a strategy.',
    );
    for (const existing of rows(ctx, project.id)) {
      if (
        existing.status !== 'active' ||
        existing.runtime !== proof.runtime ||
        existing.root !== proof.root
      )
        continue;
      const current = status(ctx, existing);
      requireThat(
        current.status !== 'active',
        'resource_busy',
        'Revoke the active strategy for this scope first.',
      );
      ctx.store.update<ReviewStrategyAdoption>(
        'review_strategy_adoptions',
        { ...existing, ...current },
        existing.revision,
      );
    }
    return insert<ReviewStrategyAdoption>(
      ctx,
      'review_strategy_adoptions',
      {
        id: id(),
        revision: 1,
        project_id: project.id,
        root: proof.root,
        evidence_id: proof.id,
        evidence_revision: proof.revision,
        candidate_id: proof.candidate_id,
        release_id: proof.release_id,
        runtime: proof.runtime,
        adapter_version: proof.adapter_version,
        model: proof.model,
        effort: proof.effort,
        implementation_hash: proof.implementation_hash,
        adopted_at: now,
        adopted_by: p.id,
        expires_at: input.expires_at,
        max_uses: input.max_uses,
        used_count: 0,
        status: 'active',
      },
      'review_strategy.adopted',
      project.id,
      c.command_id,
    );
  },
  'review_strategy.revoke': (ctx, p, c) => {
    const { adoption_id } = inputSchemas['review_strategy.revoke'].parse(c.input);
    const row = ctx.store.must<ReviewStrategyAdoption>('review_strategy_adoptions', adoption_id);
    direct(ctx, p, row.project_id, c.type, c.from_session_id);
    revision(ctx, c, row);
    if (row.revoked_at !== undefined) return row;
    const changed = ctx.store.update<ReviewStrategyAdoption>(
      'review_strategy_adoptions',
      {
        ...row,
        status: 'revoked',
        revoked_by: p.id,
        revoked_at: ctx.store.now(),
        reason: undefined,
      },
      row.revision,
    );
    ctx.store.event(
      'review_strategy.revoked',
      changed,
      row.project_id,
      { evidence_id: row.evidence_id },
      c.command_id,
    );
    return changed;
  },
};

export function selectReviewStrategy(
  ctx: ControlContext,
  delivery: Delivery,
  reviews: readonly Review[],
  head: string,
  maxBytes: number,
  basePrompt: string,
) {
  const candidate = priorFindingsContext(delivery, reviews, head, maxBytes);
  if (!candidate) return;
  const row = rows(ctx, delivery.project_id).find(
    (each) =>
      each.status === 'active' && each.root === delivery.root && each.runtime === delivery.reviewer,
  );
  if (!row || status(ctx, row).status !== 'active' || projectBudgetBlock(ctx, delivery.project_id))
    return;
  const prompt = candidate.context + basePrompt;
  const use: ReviewStrategyUse = {
    adoption_id: row.id,
    evidence_id: row.evidence_id,
    candidate_id: row.candidate_id,
    release_id: row.release_id,
    previous_review_id: candidate.previous_review_id,
    implementation_hash: row.implementation_hash,
    evidence_hash: candidate.evidence_hash,
    prepared_prompt_hash: reviewPromptHash(prompt),
    base_prompt_hash: reviewPromptHash(basePrompt),
    bytes_added: candidate.bytes,
    state: 'reserved',
  };
  return { row, use, prompt };
}

export function reserveReviewStrategy(
  ctx: ControlContext,
  review: Review,
  row: ReviewStrategyAdoption,
) {
  const count = row.used_count + 1;
  requireThat(
    row.status === 'active' &&
      count <= row.max_uses &&
      review.workflow_strategy?.adoption_id === row.id,
    'revision_conflict',
    'The strategy has no remaining authorization for this review.',
  );
  const changed = ctx.store.update<ReviewStrategyAdoption>(
    'review_strategy_adoptions',
    {
      ...row,
      used_count: count,
      status: count === row.max_uses ? 'exhausted' : 'active',
    },
    row.revision,
  );
  ctx.store.event(
    'review_strategy.reserved',
    changed,
    row.project_id,
    {
      review_id: review.id,
      delivery_id: review.delivery_id,
      evidence_id: row.evidence_id,
    },
    review.id,
  );
}

function checkDispatch(
  ctx: ControlContext,
  row: ReviewStrategyAdoption,
  session: Session,
  handle: SessionHandle,
) {
  requireThat(row.revoked_at === undefined, 'review_strategy_revoked', 'Strategy was revoked.');
  requireThat(
    row.expires_at > ctx.store.now(),
    'review_strategy_expired',
    'Strategy authorization expired.',
  );
  evidenceFor(ctx, row);
  requireThat(
    row.runtime === session.runtime &&
      row.adapter_version === handle.adapter_version &&
      row.model === session.requested_model &&
      row.effort === session.requested_effort &&
      (!handle.reported_model || handle.reported_model === row.model),
    'review_strategy_runtime_changed',
    'The native reviewer does not match the validated scope.',
  );
  requireThat(
    !projectBudgetBlock(ctx, row.project_id),
    'review_strategy_budget',
    'Project budget is paused.',
  );
}

export function recordReviewInput(
  ctx: ControlContext,
  session: Session,
  turnId: string,
  handle: SessionHandle,
  input: string,
  before: string | undefined,
  after: string | undefined,
): string {
  const outbound = (text: string) =>
    [before, text, after].filter((part) => part !== undefined).join('\n\n');
  if (!session.review_id) return outbound(input);
  return ctx.store.transaction(() => {
    const review = ctx.store.get<Review>('reviews', session.review_id!);
    if (!review?.delivery_id) return outbound(input);
    const use = review.workflow_strategy;
    let text = input;
    let reason = use?.state === 'skipped' ? (use.reason ?? 'review_strategy_skipped') : undefined;
    if (use) {
      const row = ctx.store.must<ReviewStrategyAdoption>(
        'review_strategy_adoptions',
        use.adoption_id,
      );
      if (!reason) {
        try {
          checkDispatch(ctx, row, session, handle);
        } catch (error) {
          reason = error instanceof DomainError ? error.code : 'rsi_evidence_unavailable';
        }
      }
      if (reason) {
        if (reviewPromptHash(text) !== use.base_prompt_hash) {
          text = Buffer.from(text).subarray(use.bytes_added).toString('utf8');
          requireThat(
            reviewPromptHash(text) === use.base_prompt_hash,
            'invalid_state',
            'Ordinary review prompt could not be restored.',
          );
        }
      } else
        requireThat(
          reviewPromptHash(text) === use.prepared_prompt_hash,
          'invalid_state',
          'The prepared strategy prompt changed before dispatch.',
        );
    }
    const actual = outbound(text);
    const promptHash = reviewPromptHash(actual);
    const turn = ctx.store.must<SessionTurn>('session_turns', turnId);
    if (turn.dispatched_prompt_hash !== promptHash || turn.input !== text)
      ctx.store.update<SessionTurn>(
        'session_turns',
        {
          ...turn,
          ...(use && { input: text }),
          dispatched_prompt_hash: promptHash,
        },
        turn.revision,
      );
    if (use) {
      const state = reason ? 'skipped' : 'applied';
      if (
        use.state !== state ||
        use.dispatched_prompt_hash !== promptHash ||
        reason !== use.reason
      ) {
        const restored = reason ? ctx.files.put(Buffer.from(text)).hash : undefined;
        const final = ctx.store.update<Review>(
          'reviews',
          {
            ...review,
            ...(restored && { input_hash: restored }),
            workflow_strategy: { ...use, state, reason, dispatched_prompt_hash: promptHash },
          },
          review.revision,
        );
        ctx.store.event(`review_strategy.${state}`, final, final.project_id, {
          adoption_id: use.adoption_id,
          dispatched_prompt_hash: promptHash,
          ...(reason && { reason }),
        });
      }
    }
    return actual;
  });
}
