import {
  hash,
  requireThat,
  type Delivery,
  type DeliveryDispatch,
  type DeliveryHandoff,
  type DeliveryWatch,
  type Entity,
  type Landing,
  type NeedsYouItem,
  type Project,
  type Review,
} from '@pantheon/domain';
import { inputSchemas } from '@pantheon/protocol';
import {
  projectAccess,
  revision,
  userOnly,
  type ControlContext,
  type Handlers,
} from './context.js';
import { type NeedsYouScope } from './needs-you-item.js';
import { passingReviewers } from './review-verdict.js';

const readHeads = new WeakMap<ControlContext['store'], Map<string, string>>();
export function recordDeliveryHead(ctx: ControlContext, deliveryId: string, head: string) {
  const heads = readHeads.get(ctx.store) ?? new Map<string, string>();
  readHeads.set(ctx.store, heads.set(deliveryId, head));
}

type Status = NonNullable<NeedsYouItem['delivery_attention']>;
type Attempt = {
  table: AttemptTable;
  source: Entity;
  started: number;
  time: number;
  status?: Status;
};
type AttemptTable =
  'delivery_watches' | 'delivery_dispatches' | 'delivery_handoffs' | 'reviews' | 'landings';

const nextSteps: Record<Status, string> = {
  watch_blocked: 'Open the delivery to check why the review authorization stopped.',
  delivery_unknown: 'Check the delivery and linked session for a receipt before authorizing again.',
  writer_declined: 'Open the delivery to choose who should take the work.',
  writer_unconfirmed: 'Open the linked writer session to verify its reply.',
  review_failed: 'Open the delivery to inspect the review and decide what should be fixed.',
  gate_failed: 'Open the delivery to inspect the recorded gate result.',
  landing_blocked: 'Open the delivery to inspect the landing blocker.',
  ready_to_land: 'Open the delivery to verify the current branch and landing requirements.',
  landed: 'Open the delivery to see the final target commit.',
};

function latest<T extends Entity>(
  ctx: ControlContext,
  table: AttemptTable,
  d: Delivery,
): T | undefined {
  const row = ctx.store
    .statement(
      `
    SELECT data FROM ${table}
    WHERE data->>'$.delivery_id'=? AND data->>'$.project_id'=?
      AND coalesce(data->>'$.contract_version',data->>'$.delivery_contract_version',0)=?
    ORDER BY rowid DESC LIMIT 1
  `,
    )
    .get(d.id, d.project_id, d.contract?.version ?? 0);
  return row && (JSON.parse(String(row.data)) as T);
}

export function latestDeliveryAttention(ctx: ControlContext, d: Delivery) {
  const watch = latest<DeliveryWatch>(ctx, 'delivery_watches', d);
  const dispatch = latest<DeliveryDispatch>(ctx, 'delivery_dispatches', d);
  const handoff = latest<DeliveryHandoff>(ctx, 'delivery_handoffs', d);
  const review = latest<Review>(ctx, 'reviews', d);
  const landing = latest<Landing>(ctx, 'landings', d);
  const candidates: Attempt[] = [];
  if (handoff)
    candidates.push({
      table: 'delivery_handoffs',
      source: handoff,
      started: handoff.requested_at,
      time: handoff.reply_at ?? handoff.sent_at ?? handoff.requested_at,
      status:
        handoff.state === 'unknown'
          ? 'delivery_unknown'
          : handoff.state === 'declined'
            ? 'writer_declined'
            : ['failed', 'unconfirmed'].includes(handoff.state)
              ? 'writer_unconfirmed'
              : undefined,
    });
  if (watch)
    candidates.push({
      table: 'delivery_watches',
      source: watch,
      started: watch.armed_at,
      time: watch.finished_at ?? watch.armed_at,
      status: watch.state === 'expired' || watch.state === 'failed' ? 'watch_blocked' : undefined,
    });
  if (dispatch)
    candidates.push({
      table: 'delivery_dispatches',
      source: dispatch,
      started: dispatch.requested_at,
      time: dispatch.finished_at ?? dispatch.requested_at,
      status:
        dispatch.state === 'unknown'
          ? 'delivery_unknown'
          : dispatch.state === 'failed'
            ? 'review_failed'
            : undefined,
    });
  if (review)
    candidates.push({
      table: 'reviews',
      source: review,
      started: review.started_at ?? 0,
      time: review.ended_at ?? review.started_at ?? d.created_at,
      status:
        dispatch?.state === 'unknown' && dispatch.review_id === review.id
          ? 'delivery_unknown'
          : review.state === 'running'
            ? undefined
            : !passingReviewers(review).includes(d.reviewer)
              ? 'review_failed'
              : review.range &&
                  readHeads.get(ctx.store)?.get(d.id) &&
                  readHeads.get(ctx.store)?.get(d.id) !== review.range.to_sha
                ? undefined
                : 'ready_to_land',
    });
  if (landing)
    candidates.push({
      table: 'landings',
      source: landing,
      started: landing.queued_at ?? landing.started_at ?? landing.finished_at ?? 0,
      time: landing.finished_at ?? landing.started_at ?? d.created_at,
      status:
        landing.state === 'landed' && landing.to_sha
          ? 'landed'
          : landing.state === 'blocked'
            ? landing.reason === 'gate_failed'
              ? 'gate_failed'
              : 'landing_blocked'
            : undefined,
    });
  const event =
    candidates.find((item) => item.status === 'landed') ??
    candidates.reduce<Attempt | undefined>(
      (current, item) => (!current || item.started >= current.started ? item : current),
      undefined,
    );
  return event?.status ? { ...event, status: event.status } : undefined;
}
function latestAttention(ctx: ControlContext, d: Delivery): NeedsYouItem | undefined {
  const event = latestDeliveryAttention(ctx, d);
  if (!event) return;
  const attentionId = hash([d.id, event.source.id, event.status]);
  return {
    source: { table: 'delivery_attention', id: attentionId, revision: event.source.revision },
    kind: 'delivery_attention',
    reason: 'delivery_attention',
    decision: 'other',
    project_id: d.project_id,
    delivery_id: d.id,
    delivery_title: d.title,
    delivery_attention: event.status,
    status: 'unread',
    created_at: event.time,
    actions: [],
    next_step: nextSteps[event.status],
  };
}

export function deliveryAttentionItems(ctx: ControlContext, scope: NeedsYouScope): NeedsYouItem[] {
  const seen = ctx.store.statement(
    'SELECT 1 FROM delivery_attention_reads WHERE project_id=? AND attention_id=?',
  );
  const deliveries = scope.projectId
    ? ctx.store
        .statement("SELECT data FROM deliveries WHERE data->>'$.project_id'=?")
        .all(scope.projectId)
    : ctx.store.statement('SELECT data FROM deliveries').all();
  return deliveries.flatMap(({ data }) => {
    const d = JSON.parse(String(data)) as Delivery;
    if (!scope.listedProject(d.project_id)) return [];
    const item = latestAttention(ctx, d);
    if (!item || seen.get(d.project_id, item.source.id)) return [];
    if (scope.principal.role === 'user')
      item.actions.push({ command: 'delivery.attention.read', allowed: true });
    return [item];
  });
}

export const deliveryAttentionHandlers: Handlers = {
  'delivery.attention.read': (ctx, p, c) => {
    userOnly(p);
    requireThat(
      !c.from_session_id,
      'permission_denied',
      'A direct user must read delivery attention',
    );
    const input = inputSchemas['delivery.attention.read'].parse(c.input);
    projectAccess(ctx, p, input.project_id, c.type);
    const project = ctx.store.must<Project>('projects', input.project_id);
    requireThat(project.removed_at === undefined, 'not_found', 'The project was removed');
    const d = ctx.store.must<Delivery>('deliveries', input.delivery_id);
    requireThat(
      d.project_id === project.id,
      'scope_violation',
      'Delivery belongs to a different project',
    );
    const item = latestAttention(ctx, d);
    requireThat(
      item?.source.id === input.attention_id,
      'revision_conflict',
      'The delivery has a newer update.',
    );
    revision(ctx, c, { id: item.source.id, revision: item.source.revision });
    const at = ctx.store.now();
    if (
      ctx.store
        .statement(
          `
      INSERT INTO delivery_attention_reads VALUES(?,?,?)
      ON CONFLICT(project_id,attention_id) DO NOTHING
    `,
        )
        .run(project.id, input.attention_id, at).changes
    )
      ctx.store.event(
        'delivery.attention.read',
        item.source,
        project.id,
        {
          delivery_id: d.id,
          attention_id: item.source.id,
        },
        c.command_id,
      );
    return { project_id: project.id, delivery_id: d.id, attention_id: item.source.id };
  },
};
