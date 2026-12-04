import {
  DomainError,
  id,
  requireThat,
  type BotCapability,
  type Delivery,
  type DeliveryDispatch,
  type Principal,
  type Review,
  type Session,
  type SessionTurn,
} from '@pantheon/domain';
import { command, inputSchemas, type Command } from '@pantheon/protocol';
import { requesterRefusal, userOrBot } from './bots.js';
import {
  liveProject,
  insert,
  revision,
  type ControlContext,
  type Handlers,
  type Preparers,
} from './context.js';
import { validateAcceptedWriter, readAcceptedWriterCheckout } from './delivery-handoff.js';
import { requireLiveWatchDispatch } from './delivery-watch-state.js';
import { requireDeliveryContract } from './delivery-contract.js';
import { deliveryRead } from './delivery.js';
import { isRuntimeHeld } from './runtime-hold.js';
import { projectBudgetBlock, workflowPolicy } from './workflow-policy.js';

function authorize(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
  capability: BotCapability = 'read',
  delivery?: Delivery,
) {
  userOrBot(ctx, p, projectId, capability, delivery);
  liveProject(ctx, p, projectId, 'project.delivery_dispatches');
}

function active(ctx: ControlContext, deliveryId: string) {
  return ctx.store
    .statement(
      "SELECT id FROM delivery_dispatches WHERE data->>'$.delivery_id'=? AND data->>'$.state' IN ('queued','dispatched','acknowledged')",
    )
    .get(deliveryId);
}

function waitReason(ctx: ControlContext, job: Pick<DeliveryDispatch, 'project_id' | 'reviewer'>) {
  if (!ctx.adapters.has(job.reviewer)) return 'reviewer_unavailable';
  if (isRuntimeHeld(ctx, job.reviewer)) return 'runtime_held';
  const budget = projectBudgetBlock(ctx, job.project_id);
  if (budget) return budget;
  const limit = workflowPolicy(ctx, job.project_id).runtime_parallel?.[job.reviewer] ?? 1;
  const occupied = ctx.store
    .statement(
      `SELECT COUNT(DISTINCT s.id) AS n FROM sessions s JOIN session_turns t ON t.data->>'$.session_id'=s.id
     WHERE s.data->>'$.project_id'=? AND s.data->>'$.runtime'=? AND json_extract(t.data,'$.state') IN ('queued','running')`,
    )
    .get(job.project_id, job.reviewer);
  if (Number(occupied?.n) >= limit) return 'reviewer_capacity';
}

function update(
  ctx: ControlContext,
  job: DeliveryDispatch,
  fields: Partial<DeliveryDispatch>,
  cause: string,
) {
  const next = ctx.store.update('delivery_dispatches', { ...job, ...fields }, job.revision);
  ctx.store.event(`delivery.dispatch.${next.state}`, next, next.project_id, next, cause);
  return next;
}

function guardRequest(
  ctx: ControlContext,
  principal: Principal,
  cmd: Command,
  deliveryId: string,
  version: number,
) {
  requireThat(
    !cmd.from_session_id,
    'permission_denied',
    'Queueing a review requires a direct user request',
  );
  const d = ctx.store.must<Delivery>('deliveries', deliveryId);
  authorize(ctx, principal, d.project_id, 'delivery', d);
  revision(ctx, cmd);
  requireThat(
    requireDeliveryContract(d) === version,
    'revision_conflict',
    'The delivery contract changed. Refresh before queueing.',
  );
  requireThat(
    !active(ctx, d.id),
    'resource_busy',
    'This delivery already has an authorized review in progress.',
  );
  return d;
}

export function insertReviewDispatch(
  ctx: ControlContext,
  d: Delivery,
  input: Pick<DeliveryDispatch, 'delivery_id' | 'contract_version' | 'base_sha' | 'head_sha'>,
  requestedBy: string,
  cause: string,
  watch?: Pick<DeliveryDispatch, 'watch_id' | 'observed_target_sha'>,
) {
  requireThat(
    ctx.store.db.isTransaction &&
      requireDeliveryContract(d) === input.contract_version &&
      d.id === input.delivery_id,
    'invalid_state',
    'Dispatch requires its authorized delivery transaction.',
  );
  requireThat(
    !active(ctx, d.id),
    'resource_busy',
    'A review is already authorized for this delivery.',
  );
  const busy = ctx.store
    .statement(
      "SELECT id FROM reviews WHERE data->>'$.delivery_id'=? AND data->>'$.state'='running'",
    )
    .get(d.id);
  requireThat(!busy, 'resource_busy', 'This delivery already has a running review.');
  const landing = ctx.store
    .statement(
      "SELECT id FROM landings WHERE data->>'$.delivery_id'=? AND data->>'$.state' IN ('queued','running','landed') LIMIT 1",
    )
    .get(d.id);
  requireThat(!landing, 'invalid_state', 'This delivery is landing or has already landed.');
  const job: DeliveryDispatch = {
    ...input,
    ...watch,
    id: id(),
    revision: 1,
    project_id: d.project_id,
    reviewer: d.reviewer,
    requested_by: requestedBy,
    requested_at: ctx.store.now(),
    state: 'queued',
  };
  job.reason = waitReason(ctx, job);
  return insert(ctx, 'delivery_dispatches', job, 'delivery.dispatch.queued', d.project_id, cause);
}
export function cancelWatchDispatch(
  ctx: ControlContext,
  watchId: string,
  jobId: string,
  cause: string,
) {
  const job = ctx.store.must<DeliveryDispatch>('delivery_dispatches', jobId);
  requireThat(
    job.watch_id === watchId && job.state === 'queued',
    'invalid_state',
    'This review has already passed the cancellation boundary.',
  );
  return update(
    ctx,
    job,
    { state: 'cancelled', finished_at: ctx.store.now(), reason: undefined },
    cause,
  );
}

export const deliveryDispatchPreparers: Preparers = {
  'delivery.dispatch.queue': async (ctx, p, cmd) => {
    const input = inputSchemas['delivery.dispatch.queue'].parse(cmd.input);
    guardRequest(ctx, p, cmd, input.delivery_id, input.contract_version);
    const view = await deliveryRead(ctx, p, input.delivery_id);
    requireThat(
      view.base_sha === input.base_sha && view.head_sha === input.head_sha,
      'revision_conflict',
      'The review range changed. Refresh the delivery before queueing.',
    );
    requireThat(
      view.can_review,
      'invalid_state',
      view.reason ?? 'This delivery cannot be reviewed now.',
    );
    return (ctx, p, cmd) => {
      const d = guardRequest(ctx, p, cmd, input.delivery_id, input.contract_version);
      return insertReviewDispatch(ctx, d, input, p.id, cmd.command_id);
    };
  },
};

export const deliveryDispatchHandlers: Handlers = {
  'delivery.dispatch.cancel': (ctx, p, cmd) => {
    requireThat(
      !cmd.from_session_id,
      'permission_denied',
      'Cancellation requires a direct user request',
    );
    const { dispatch_id } = inputSchemas['delivery.dispatch.cancel'].parse(cmd.input);
    const job = ctx.store.must<DeliveryDispatch>('delivery_dispatches', dispatch_id);
    authorize(
      ctx,
      p,
      job.project_id,
      'delivery',
      ctx.store.must<Delivery>('deliveries', job.delivery_id),
    );
    revision(ctx, cmd, job);
    requireThat(
      job.state === 'queued',
      'invalid_state',
      'Only a queued authorization can be cancelled.',
    );
    return update(
      ctx,
      job,
      { state: 'cancelled', finished_at: ctx.store.now(), reason: undefined },
      cmd.command_id,
    );
  },
};

export function projectDeliveryDispatches(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
): DeliveryDispatch[] {
  authorize(ctx, p, projectId);
  return ctx.store
    .statement(
      "SELECT data FROM delivery_dispatches WHERE data->>'$.project_id'=? ORDER BY rowid DESC",
    )
    .all(projectId)
    .map((row) => JSON.parse(String(row.data)) as DeliveryDispatch);
}

export function requireReviewDispatch(
  ctx: ControlContext,
  cmd: Command,
  delivery: Delivery | undefined,
  dispatchId: string | undefined,
) {
  if (!dispatchId) {
    if (delivery)
      requireThat(
        !active(ctx, delivery.id),
        'resource_busy',
        'This delivery has an authorized review. Cancel the queued authorization or wait for the review to finish.',
      );
    return;
  }
  const job = ctx.store.must<DeliveryDispatch>('delivery_dispatches', dispatchId);
  const input = inputSchemas['review.range'].parse(cmd.input);
  requireThat(
    delivery &&
      job.delivery_id === delivery.id &&
      job.project_id === delivery.project_id &&
      job.requested_by === cmd.actor &&
      !cmd.from_session_id &&
      job.id === cmd.command_id &&
      job.id === cmd.idempotency_key &&
      job.reviewer === delivery.reviewer &&
      input.expected_range?.from_sha === job.base_sha &&
      input.expected_range.to_sha === job.head_sha &&
      job.contract_version === requireDeliveryContract(delivery) &&
      job.contract_version === input.expected_contract_version,
    'invalid_input',
    'This command does not match the authorized review.',
  );
  requireThat(
    job.state === 'queued',
    'invalid_state',
    'This review authorization is no longer queued.',
  );
  const h = requireLiveWatchDispatch(ctx, job, delivery);
  if (h) validateAcceptedWriter(ctx, delivery, h);
  const wait = waitReason(ctx, job);
  if (wait) throw new DomainError('dispatch_wait', wait);
  return job;
}

export async function verifyWatchCheckout(ctx: ControlContext, job: DeliveryDispatch, d: Delivery) {
  const h = requireLiveWatchDispatch(ctx, job, d);
  if (!h) return;
  const git = await readAcceptedWriterCheckout(ctx, d, h);
  requireThat(
    git.target === job.observed_target_sha,
    'watch_target_changed',
    'The watched target moved while the review was queued.',
  );
  requireThat(
    git.head === job.head_sha,
    'revision_conflict',
    'The watched source moved while the review was queued.',
  );
}

export function markReviewDispatched(ctx: ControlContext, review: Review, cause: string) {
  if (!review.delivery_dispatch_id) return;
  const job = ctx.store.must<DeliveryDispatch>('delivery_dispatches', review.delivery_dispatch_id);
  requireThat(
    job.state === 'queued' &&
      job.delivery_id === review.delivery_id &&
      job.project_id === review.project_id &&
      job.contract_version === (review.delivery_contract_version ?? 0) &&
      review.runtimes.length === 1 &&
      review.runtimes[0] === job.reviewer &&
      job.id === cause &&
      review.range?.from_sha === job.base_sha &&
      review.range.to_sha === job.head_sha,
    'revision_conflict',
    'The authorization no longer matches this review.',
  );
  update(
    ctx,
    job,
    {
      state: 'dispatched',
      review_id: review.id,
      dispatched_at: ctx.store.now(),
      reason: undefined,
    },
    cause,
  );
}

function observe(ctx: ControlContext, job: DeliveryDispatch) {
  const review = job.review_id && ctx.store.get<Review>('reviews', job.review_id);
  const sessionId = review && review.session_ids[0];
  const session = sessionId && ctx.store.get<Session>('sessions', sessionId);
  const row =
    sessionId &&
    ctx.store
      .statement(
        "SELECT data FROM session_turns WHERE data->>'$.session_id'=? ORDER BY rowid LIMIT 1",
      )
      .get(sessionId);
  const turn = row ? (JSON.parse(String(row.data)) as SessionTurn) : undefined;
  const finish = (state: DeliveryDispatch['state'], reason?: string) =>
    update(ctx, job, { state, reason, finished_at: ctx.store.now() }, job.id);
  if (!review || !session || !turn) return finish('unknown', 'missing_execution_receipt');
  const ack = ctx.store
    .statement(
      "SELECT created_at FROM events WHERE aggregate_id=? AND kind='session.turn.delivery' AND payload->>'$.delivery' IN ('delivered','queued') ORDER BY sequence LIMIT 1",
    )
    .get(turn.id);
  const verdict = review.verdicts?.find(
    (v) => v.runtime === job.reviewer && (!v.session_id || v.session_id === session.id),
  );
  const ackTime = ack
    ? Number(ack.created_at)
    : (verdict?.at ??
      (['delivered', 'queued'].includes(turn.delivery) ? ctx.store.now() : undefined));
  if (job.state === 'dispatched' && ackTime !== undefined)
    job = update(ctx, job, { state: 'acknowledged', acknowledged_at: ackTime }, job.id);
  const uncertain =
    session.state === 'reconciling' ||
    ctx.store
      .statement(
        "SELECT 1 FROM events WHERE aggregate_id IN (?,?) AND kind IN ('session.reconciling','session.turn.delivery_unknown') LIMIT 1",
      )
      .get(session.id, turn.id);
  if (uncertain && !verdict) return finish('unknown', 'native_delivery_unknown');
  if (review.state === 'completed' && !review.incomplete) return finish('completed');
  if (review.state !== 'running') return finish('failed', review.incomplete ?? 'review_failed');
}

export async function advanceDeliveryDispatches(
  ctx: ControlContext,
  execute: (p: Principal, cmd: Command) => unknown,
) {
  const pending = ctx.store
    .statement(
      "SELECT id FROM delivery_dispatches WHERE data->>'$.state' IN ('dispatched','acknowledged','queued') ORDER BY rowid",
    )
    .all();
  for (const row of pending) {
    if (ctx.closing) return;
    const job = ctx.store.must<DeliveryDispatch>('delivery_dispatches', String(row.id));
    if (job.state === 'dispatched' || job.state === 'acknowledged') {
      ctx.store.transaction(() => observe(ctx, job));
      continue;
    }
    if (job.state !== 'queued') continue;
    const refused = requesterRefusal(
      ctx,
      job.requested_by,
      ctx.store.must<Delivery>('deliveries', job.delivery_id),
      'delivery',
    );
    if (refused) {
      ctx.store.transaction(() => {
        const current = ctx.store.must<DeliveryDispatch>('delivery_dispatches', job.id);
        if (current.state === 'queued')
          update(
            ctx,
            current,
            { state: 'cancelled', reason: refused, finished_at: ctx.store.now() },
            job.id,
          );
      });
      continue;
    }
    try {
      const principal: Principal = { id: job.requested_by, role: 'user' };
      authorize(ctx, principal, job.project_id);
      const delivery = ctx.store.must<Delivery>('deliveries', job.delivery_id);
      requireThat(
        requireDeliveryContract(delivery) === job.contract_version,
        'revision_conflict',
        'Authorized contract changed.',
      );
      requireLiveWatchDispatch(ctx, job, delivery);
      const wait = waitReason(ctx, job);
      if (wait) throw new DomainError('dispatch_wait', wait);
      const cmd = command(
        job.requested_by,
        'review.range',
        {
          delivery_id: job.delivery_id,
          dispatch_id: job.id,
          root: delivery.root,
          base: `refs/heads/${delivery.target_branch}`,
          head: `refs/heads/${delivery.branch}`,
          expected_range: { from_sha: job.base_sha, to_sha: job.head_sha },
          expected_contract_version: job.contract_version,
        },
        null,
        job.id,
      );
      await execute(principal, { ...cmd, command_id: job.id });
    } catch (error) {
      const current = ctx.store.must<DeliveryDispatch>('delivery_dispatches', job.id);
      if (current.state !== 'queued') continue;
      ctx.store.transaction(() => {
        if (error instanceof DomainError && error.code === 'dispatch_wait') {
          if (current.reason !== error.message)
            update(ctx, current, { reason: error.message }, job.id);
          return;
        }
        const known = error instanceof DomainError;
        update(
          ctx,
          current,
          {
            state: known ? 'failed' : 'unknown',
            reason: known ? error.code : 'dispatch_receipt_unknown',
            finished_at: ctx.store.now(),
          },
          job.id,
        );
      });
      if (!(error instanceof DomainError)) ctx.diagnostic(error);
    }
  }
}
