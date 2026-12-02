import {
  type AgentEvent,
  type Delivery,
  type DeliveryHandoff,
  type SessionTurn,
} from '@pantheon/domain';
import type { ControlContext } from './context.js';

export interface StoredHandoff extends DeliveryHandoff {
  binding: {
    workspace_id: string;
    epoch: number;
    dev: number;
    ino: number;
    repo_dev: number;
    repo_ino: number;
    native_id?: string;
    configuration: string;
  };
  nonce: string;
  candidate_reply?: 'accepted' | 'declined' | 'invalid';
}

export function publicHandoff({
  binding,
  nonce,
  candidate_reply,
  ...handoff
}: StoredHandoff): DeliveryHandoff {
  return handoff;
}

export function deliveryHandoffs(ctx: ControlContext, delivery: Delivery) {
  return ctx.store
    .statement(
      "SELECT data FROM delivery_handoffs WHERE data->>'$.delivery_id'=? AND data->>'$.project_id'=? ORDER BY rowid DESC",
    )
    .all(delivery.id, delivery.project_id)
    .map((row) => publicHandoff(JSON.parse(String(row.data)) as StoredHandoff));
}

export function canOfferHandoff(
  handoffs: DeliveryHandoff[],
  delivery: Delivery,
  head: string | null,
  target: string | null,
  review: string | null,
) {
  return !handoffs.some(
    (h) =>
      ['queued', 'assigned', 'sending', 'delivered', 'unknown'].includes(h.state) ||
      (h.state === 'accepted' &&
        h.contract_version === delivery.contract?.version &&
        h.expected_head === head &&
        h.expected_target === target &&
        (h.review_id ?? null) === review),
  );
}

export function changeHandoff(
  ctx: ControlContext,
  current: StoredHandoff,
  fields: Partial<StoredHandoff>,
  cause?: string,
) {
  const next = ctx.store.update('delivery_handoffs', { ...current, ...fields }, current.revision);
  ctx.store.event(
    `delivery.handoff.${next.state}`,
    next,
    next.project_id,
    publicHandoff(next),
    cause ?? next.id,
  );
  return next;
}

function byTurn(ctx: ControlContext, turnId: string) {
  const row = ctx.store
    .statement("SELECT data FROM delivery_handoffs WHERE data->>'$.turn_id'=?")
    .get(turnId);
  return row && (JSON.parse(String(row.data)) as StoredHandoff);
}

export function recordHandoffTransport(
  ctx: ControlContext,
  turnId: string,
  status: 'delivered' | 'queued' | 'rejected' | 'native_rejected' | 'unknown' | 'ended',
  reason?: string,
) {
  if (status === 'queued') return;
  const apply = () => {
    const h = byTurn(ctx, turnId);
    if (!h) return;
    if (status === 'delivered') {
      if (h.sent_at === undefined || h.delivered_at !== undefined) return;
      const state = h.state === 'sending' ? 'delivered' : h.state;
      changeHandoff(ctx, h, {
        state,
        delivered_at: ctx.store.now(),
        ...(state === 'delivered' && { reason: undefined }),
      });
    } else if (
      ['assigned', 'sending', 'delivered'].includes(h.state) ||
      (h.state === 'unknown' && status === 'native_rejected')
    ) {
      const uncertain = status !== 'native_rejected' && h.sent_at !== undefined;
      changeHandoff(ctx, h, {
        state: uncertain ? 'unknown' : 'failed',
        reason: uncertain ? 'native_delivery_unknown' : (reason ?? 'native_rejected'),
      });
    }
  };
  if (ctx.store.db.isTransaction) apply();
  else ctx.store.transaction(apply);
}

export function observeHandoffEvent(ctx: ControlContext, sessionId: string, event: AgentEvent) {
  if (
    !event.turn_id ||
    !['writer_handoff.reply_text', 'turn.started', 'turn.completed'].includes(event.kind)
  )
    return;
  const h = byTurn(ctx, event.turn_id);
  if (
    !h ||
    h.session_id !== sessionId ||
    h.sent_at === undefined ||
    h.reply_at !== undefined ||
    !['sending', 'delivered', 'unknown', 'recalled'].includes(h.state)
  )
    return;
  const now = ctx.store.now();
  if (event.kind === 'turn.started') {
    if (h.delivered_at === undefined)
      changeHandoff(ctx, h, {
        delivered_at: now,
        state: h.state === 'sending' ? 'delivered' : h.state,
        reason: h.state === 'unknown' ? h.reason : undefined,
      });
  } else if (event.kind === 'writer_handoff.reply_text') {
    const text = event.text.length <= 160 ? event.text.trim() : '';
    const choice = h.candidate_reply
      ? 'invalid'
      : text === `ACCEPT ${h.nonce}`
        ? 'accepted'
        : text === `DECLINE ${h.nonce}`
          ? 'declined'
          : 'invalid';
    if (choice !== h.candidate_reply)
      ctx.store.update('delivery_handoffs', { ...h, candidate_reply: choice }, h.revision);
  } else if (event.kind === 'turn.completed') {
    const completed = event.status === 'completed';
    const reply = completed && h.candidate_reply !== 'invalid' ? h.candidate_reply : undefined;
    const uncertain = !completed && h.delivered_at === undefined;
    const state =
      h.recalled_at !== undefined
        ? 'recalled'
        : (reply ?? (completed ? 'unconfirmed' : uncertain ? 'unknown' : 'failed'));
    changeHandoff(ctx, h, {
      state,
      ...(reply && { reply, reply_at: now }),
      ...(completed && { delivered_at: h.delivered_at ?? now }),
      reason:
        reply || state === 'recalled'
          ? undefined
          : completed
            ? 'no_explicit_reply'
            : uncertain
              ? 'native_delivery_unknown'
              : 'native_turn_failed',
    });
  }
}

export function recoverDeliveryHandoffs(ctx: ControlContext) {
  for (const row of ctx.store
    .statement(
      "SELECT data FROM delivery_handoffs WHERE data->>'$.state' IN ('assigned','sending','delivered')",
    )
    .all()) {
    const h = JSON.parse(String(row.data)) as StoredHandoff;
    const t = h.turn_id && ctx.store.get<SessionTurn>('session_turns', h.turn_id);
    if (h.state === 'assigned' && t && (t.state === 'queued' || t.state === 'running')) continue;
    const sent = h.sent_at !== undefined;
    changeHandoff(ctx, h, {
      state: sent ? 'unknown' : 'failed',
      reason: sent ? 'native_delivery_unknown' : 'original_turn_unavailable',
    });
  }
}

export function pendingTurnOutbox(ctx: ControlContext, turnId: string) {
  return ctx.store
    .statement(
      "SELECT id FROM outbox WHERE kind='session.turn' AND state='pending' AND payload->>'$.turn_id'=?",
    )
    .get(turnId);
}
