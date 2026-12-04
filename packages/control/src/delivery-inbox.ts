import {
  hash,
  requireThat,
  type DeliveryCoordinator,
  type DeliveryInboxDecision,
  type DeliveryInboxKind,
  type DeliveryInboxView,
  type Project,
  type Delivery,
  type Principal,
  type Entity,
} from '@pantheon/domain';
import {
  inputSchemas,
  type querySchemas,
  type Command,
  type DeliveryView,
} from '@pantheon/protocol';
import { liveProject, userOnly, revision, type Handlers, type ControlContext } from './context.js';
import { userOrBot } from './bots.js';
import { buildDeliveryView } from './delivery.js';
import { latestDeliveryAttention } from './delivery-attention.js';
import { passingReviewers, type ReviewResult } from './review-verdict.js';

type Decision = DeliveryInboxDecision;
type Source = Decision['source_table'];
type Summary = Pick<
  Decision,
  | 'project_id'
  | 'delivery_id'
  | 'title'
  | 'root'
  | 'branch'
  | 'target_branch'
  | 'writer'
  | 'reviewer'
  | 'contract_version'
  | 'contract_accepted_at'
>;
type Snapshot = Partial<
  Record<
    | 'reason'
    | 'expected_head'
    | 'expected_target'
    | 'head_sha'
    | 'base_sha'
    | 'observed_target_sha'
    | 'observed_head_sha'
    | 'observed_base_sha'
    | 'armed_target_sha'
    | 'armed_source_sha'
    | 'from_sha'
    | 'to_sha'
    | 'source_head_sha'
    | 'delivery_target_sha'
    | 'session_id'
    | 'review_id'
    | 'handoff_id'
    | 'watch_id'
    | 'dispatch_id'
    | 'delivery_review_id'
    | 'adoption_id'
    | 'evidence_id',
    string | null
  >
> &
  Entity & {
    state: string;
    contract_version: number;
    finished_at?: number;
    reply_at?: number;
    ended_at?: number;
    requested_at?: number;
    started_at?: number;
    armed_at?: number;
  };
export interface InboxWake extends Entity {
  delivery_id: string;
  progress: { stage: string; head_sha: string | null; revision: number };
  lines: string[];
}
function owned(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
  action: string,
  c?: Command,
  bots = false,
) {
  const bot = bots ? userOrBot(ctx, p, projectId, 'read') : undefined;
  if (!bots) userOnly(p);
  requireThat(!c?.from_session_id, 'permission_denied', 'A direct user is required.');
  const project = liveProject(ctx, p, projectId, action);
  const coordinator = ctx.store.get<DeliveryCoordinator>('delivery_coordinators', projectId);
  requireThat(
    !coordinator || bot || coordinator.owner_principal_id === p.id,
    'permission_denied',
    'This coordinator belongs to another user.',
  );
  return { project, coordinator };
}
function includes(c: DeliveryCoordinator, deliveryId: string) {
  return c.delivery_ids === null || c.delivery_ids.includes(deliveryId);
}
function summary(d: Delivery): Summary {
  return {
    project_id: d.project_id,
    delivery_id: d.id,
    title: d.title,
    root: d.root,
    branch: d.branch,
    target_branch: d.target_branch,
    writer: d.writer,
    reviewer: d.reviewer,
    contract_version: d.contract?.version ?? 0,
    contract_accepted_at: d.contract?.accepted?.at ?? null,
  };
}
function changed(ctx: ControlContext, item: Decision, cause = '') {
  ctx.store.event(
    'delivery.inbox.changed',
    item,
    item.project_id,
    { decision_id: item.id, delivery_id: item.delivery_id, status: item.status },
    cause,
  );
}
function snapshotKind(table: Source, s: Snapshot, d: Summary): DeliveryInboxKind | undefined {
  if (table === 'delivery_handoffs')
    return s.state === 'declined'
      ? 'writer_declined'
      : s.state === 'failed' || s.state === 'unconfirmed'
        ? 'writer_unconfirmed'
        : s.state === 'unknown'
          ? 'delivery_unknown'
          : s.state === 'accepted'
            ? 'authorize_watch'
            : undefined;
  if (table === 'delivery_watches')
    return ['failed', 'expired'].includes(s.state) ? 'watch_blocked' : undefined;
  if (table === 'delivery_dispatches')
    return s.state === 'unknown'
      ? 'delivery_unknown'
      : s.state === 'failed'
        ? 'review_failed'
        : undefined;
  if (table === 'landings')
    return s.state === 'blocked'
      ? s.reason === 'gate_failed'
        ? 'gate_failed'
        : 'landing_blocked'
      : undefined;
  if (table === 'reviews' && s.state !== 'running')
    return passingReviewers(s as unknown as ReviewResult).includes(d.reviewer)
      ? 'ready_to_land'
      : 'review_failed';
}
function draft(
  d: Summary,
  table: Source,
  s: Snapshot,
  kind: DeliveryInboxKind,
  now: number,
): Decision {
  const head =
    s.expected_head ??
    s.head_sha ??
    s.observed_head_sha ??
    s.armed_source_sha ??
    s.source_head_sha ??
    (table === 'reviews' ? s.to_sha : null) ??
    null;
  const target =
    s.expected_target ??
    s.observed_target_sha ??
    s.armed_target_sha ??
    s.delivery_target_sha ??
    null;
  const reason = s.reason ?? null;
  const identity = hash([
    d.project_id,
    d.delivery_id,
    d.contract_version,
    table,
    s.id,
    kind,
    head,
    target,
    reason,
  ]);
  return {
    ...d,
    id: identity,
    revision: 1,
    seq: 0,
    kind,
    status: 'open',
    source_table: table,
    source_id: s.id,
    source_revision: s.revision,
    created_at:
      s.finished_at ??
      s.ended_at ??
      s.reply_at ??
      s.started_at ??
      s.armed_at ??
      s.requested_at ??
      now,
    reason,
    head_sha: head,
    target_sha: target,
    base_sha: s.base_sha ?? s.from_sha ?? s.observed_base_sha ?? null,
    session_id: s.session_id ?? null,
    review_id: table === 'reviews' ? s.id : (s.review_id ?? s.delivery_review_id ?? null),
    handoff_id: table === 'delivery_handoffs' ? s.id : (s.handoff_id ?? null),
    watch_id: table === 'delivery_watches' ? s.id : (s.watch_id ?? null),
    dispatch_id: table === 'delivery_dispatches' ? s.id : (s.dispatch_id ?? null),
    landing_id: table === 'landings' ? s.id : null,
    adoption_id: s.adoption_id ?? null,
    evidence_id: s.evidence_id ?? null,
    next_actor: 'user',
    actions: [],
  };
}
function save(ctx: ControlContext, next: Decision): boolean {
  const existing = ctx.store.get<Decision>('delivery_inbox_decisions', next.id);
  if (existing) {
    if (
      existing.status !== 'done' &&
      (existing.status === 'superseded' ||
        existing.head_sha !== next.head_sha ||
        existing.target_sha !== next.target_sha ||
        existing.base_sha !== next.base_sha ||
        JSON.stringify(existing.actions) !== JSON.stringify(next.actions))
    ) {
      const row = ctx.store.update(
        'delivery_inbox_decisions',
        { ...next, seq: existing.seq, created_at: existing.created_at },
        existing.revision,
      );
      changed(ctx, row);
      return existing.status === 'superseded';
    }
    return false;
  }
  const seq = Number(
    ctx.store
      .statement("SELECT coalesce(max(data->>'$.seq'),0)+1 AS seq FROM delivery_inbox_decisions")
      .get()?.seq,
  );
  const row = ctx.store.insert('delivery_inbox_decisions', { ...next, seq });
  changed(ctx, row);
  return true;
}
function withRead(ctx: ControlContext, row: Decision): Decision {
  const r = ctx.store
    .statement('SELECT at FROM delivery_inbox_reads WHERE decision_id=?')
    .get(row.id);
  return r ? { ...row, read_at: Number(r.at) } : row;
}
function live(ctx: ControlContext, v: DeliveryView): Decision[] {
  const d = v.delivery,
    meta = summary(d),
    now = ctx.store.now();
  const out: Decision[] = [];
  if (v.stage === 'landed' || v.stage === 'landing') return out;
  const att = latestDeliveryAttention(ctx, d);
  if (att && att.status !== 'landed') {
    const raw = ctx.store
      .statement(`SELECT source FROM delivery_inbox_source_${att.table} WHERE id=?`)
      .get(att.source.id);
    if (raw) {
      const s = JSON.parse(String(raw.source)) as Snapshot;
      const item = draft(meta, att.table, s, att.status, now);
      const staleRange =
        (item.head_sha && v.head_sha && item.head_sha !== v.head_sha) ||
        (item.target_sha && v.target_sha && item.target_sha !== v.target_sha);
      if (
        (!staleRange || att.status === 'delivery_unknown') &&
        (att.status !== 'ready_to_land' || (v.review_id === item.review_id && v.can_land))
      ) {
        if (
          v.can_offer_handoff &&
          item.review_id === v.review_id &&
          ['review_failed', 'writer_declined', 'writer_unconfirmed'].includes(item.kind)
        )
          item.actions = ['offer_handoff'];
        item.head_sha ??= v.head_sha;
        item.target_sha ??= v.target_sha;
        item.base_sha ??= v.base_sha;
        out.push(item);
      }
    }
  }
  const h = v.handoffs?.find(
    (h) =>
      h.contract_version === meta.contract_version &&
      h.expected_head === v.head_sha &&
      h.expected_target === v.target_sha &&
      (h.review_id ?? null) === v.review_id,
  );
  if (v.can_arm_watch && h) {
    const item = draft(meta, 'delivery_handoffs', h, 'authorize_watch', now);
    item.base_sha = v.base_sha;
    item.actions = ['arm_watch'];
    out.push(item);
  } else if (v.can_offer_handoff && !out.some((i) => i.actions.includes('offer_handoff'))) {
    const s: Snapshot = {
      id: h?.id ?? v.review_id ?? d.id,
      revision:
        h?.revision ??
        (v.review_id ? ctx.store.get<Entity>('reviews', v.review_id)?.revision : undefined) ??
        d.revision,
      state: 'writing',
      contract_version: meta.contract_version,
      expected_head: v.head_sha,
      expected_target: v.target_sha,
      base_sha: v.base_sha,
      review_id: v.review_id,
    };
    const item = draft(
      meta,
      h ? 'delivery_handoffs' : v.review_id ? 'reviews' : 'deliveries',
      s,
      'choose_writer',
      now,
    );
    item.actions = ['offer_handoff'];
    out.push(item);
  }
  return out;
}
function projectRows(
  ctx: ControlContext,
  profile: DeliveryCoordinator,
  limit: number,
  before?: number,
  status: string = 'open',
  generation?: number,
) {
  const filters = ["d.data->>'$.project_id'=?"],
    args: (string | number)[] = [profile.project_id];
  if (status !== 'all') {
    filters.push("d.data->>'$.status'=?");
    args.push(status);
  }
  if (before !== undefined) {
    filters.push("d.data->>'$.seq'<?");
    args.push(before);
  }
  if (profile.delivery_ids !== null) {
    filters.push("d.data->>'$.delivery_id' IN (SELECT value FROM json_each(?))");
    args.push(JSON.stringify(profile.delivery_ids));
  }
  if (generation !== undefined) {
    filters.push(
      "EXISTS(SELECT 1 FROM delivery_inbox_refresh r WHERE r.delivery_id=d.data->>'$.delivery_id' AND r.next_check>? AND r.generation=r.observed_generation)",
    );
    args.push(ctx.store.now());
    filters.push(
      'NOT EXISTS(SELECT 1 FROM delivery_coordinator_batch_items i WHERE i.coordinator_id=? AND i.binding_generation=? AND i.decision_id=d.id)',
    );
    args.push(profile.id, generation);
  }
  return ctx.store
    .statement(
      `SELECT d.data FROM delivery_inbox_decisions d WHERE ${filters.join(' AND ')} ORDER BY d.data->>'$.seq' ${generation === undefined ? 'DESC' : 'ASC'} LIMIT ?`,
    )
    .all(...args, limit)
    .map((row) => JSON.parse(String(row.data)) as Decision);
}
export function coordinatorOpenDecisions(
  ctx: ControlContext,
  profile: DeliveryCoordinator,
  limit: number,
  bindingGeneration?: number,
) {
  const current = ctx.store.get<DeliveryCoordinator>('delivery_coordinators', profile.id);
  if (
    !current ||
    current.project_id !== profile.project_id ||
    current.scope_generation !== profile.scope_generation ||
    ctx.store.get<Project>('projects', profile.project_id)?.removed_at !== undefined
  )
    return [];
  return projectRows(
    ctx,
    current,
    Math.max(0, Math.min(limit, 100)),
    undefined,
    'open',
    bindingGeneration,
  );
}
export function projectDeliveryInbox(
  ctx: ControlContext,
  p: Principal,
  input: ReturnType<(typeof querySchemas)['project.delivery_inbox']['parse']>,
): DeliveryInboxView {
  const { coordinator } = owned(ctx, p, input.project_id, 'project.delivery_inbox');
  const limit = input.limit ?? 25,
    rows = coordinator ? projectRows(ctx, coordinator, limit + 1, input.before, input.status) : [],
    items = rows.slice(0, limit).map((row) => withRead(ctx, row));
  return {
    coordinator: coordinator ?? null,
    items,
    has_more: rows.length > limit,
    next_cursor: rows.length > limit ? items.at(-1)!.seq : null,
  };
}

function currentItem(
  ctx: ControlContext,
  p: Principal,
  c: Command,
  projectId: string,
  decisionId: string,
) {
  const { coordinator } = owned(ctx, p, projectId, c.type, c, true);
  const row = ctx.store.must<Decision>('delivery_inbox_decisions', decisionId);
  requireThat(
    coordinator && row.project_id === projectId && includes(coordinator, row.delivery_id),
    'scope_violation',
    'Decision is outside the coordinator’s scope.',
  );
  return row;
}
function resolve(
  ctx: ControlContext,
  row: Decision,
  kind: 'user' | 'handoff' | 'watch',
  id: string,
  c: Command,
) {
  const saved = ctx.store.update<Decision>(
    'delivery_inbox_decisions',
    {
      ...row,
      status: 'done',
      next_actor: null,
      actions: [],
      resolved_by: { kind, id, command_id: c.command_id, at: ctx.store.now() },
    },
    row.revision,
  );
  changed(ctx, saved, c.command_id);
  return saved;
}
function pendingFact(ctx: ControlContext, work: string) {
  return (
    ctx.store
      .statement(
        'SELECT generation<>observed_generation AS pending FROM delivery_inbox_refresh WHERE delivery_id=?',
      )
      .get(work)?.pending !== 0
  );
}
export function resolveInboxAction(
  ctx: ControlContext,
  p: Principal,
  c: Command,
  d: Delivery,
  input: {
    decision_id?: string;
    decision_revision?: number;
    expected_head: string;
    expected_target: string;
    contract_version: number;
    handoff_id?: string;
    review_id?: string;
  },
  kind: 'handoff' | 'watch',
  id: string,
) {
  if (!input.decision_id && input.decision_revision === undefined) return;
  requireThat(
    input.decision_id && input.decision_revision !== undefined,
    'invalid_input',
    'Supply the decision and its revision together.',
  );
  const row = currentItem(ctx, p, c, d.project_id, input.decision_id);
  requireThat(
    row.delivery_id === d.id &&
      row.revision === input.decision_revision &&
      row.status === 'open' &&
      row.actions.includes(kind === 'handoff' ? 'offer_handoff' : 'arm_watch') &&
      row.contract_version === input.contract_version &&
      row.head_sha === input.expected_head &&
      row.target_sha === input.expected_target &&
      (kind === 'watch'
        ? row.handoff_id === input.handoff_id
        : row.review_id === (input.review_id ?? null)) &&
      !pendingFact(ctx, d.id),
    'revision_conflict',
    'The delivery decision changed. Refresh the inbox.',
  );
  resolve(ctx, row, kind, id, c);
}
export const deliveryInboxHandlers: Handlers = {
  'delivery.coordinator.set': (ctx, p, c) => {
    const i = inputSchemas['delivery.coordinator.set'].parse(c.input),
      { project, coordinator: old } = owned(ctx, p, i.project_id, c.type, c);
    revision(ctx, c, old);
    const scope =
      i.delivery_ids === undefined
        ? (old?.delivery_ids ?? null)
        : i.delivery_ids === null
          ? null
          : [...new Set(i.delivery_ids)].sort();
    if (scope)
      for (const id of scope)
        requireThat(
          ctx.store.get<Delivery>('deliveries', id)?.project_id === project.id,
          'scope_violation',
          'Delivery does not belong to this project.',
        );
    const same = JSON.stringify(scope) === JSON.stringify(old?.delivery_ids),
      now = ctx.store.now();
    if (old && same && old.name === i.name) return old;
    const value: DeliveryCoordinator = {
      id: project.id,
      project_id: project.id,
      revision: old?.revision ?? 1,
      owner_principal_id: p.id,
      name: i.name,
      delivery_ids: scope,
      scope_generation: (old?.scope_generation ?? 0) + (same ? 0 : 1),
      created_at: old?.created_at ?? now,
      updated_at: now,
    };
    const saved = old
      ? ctx.store.update('delivery_coordinators', value, old.revision)
      : ctx.store.insert('delivery_coordinators', value);
    if (!same) {
      ctx.store.statement('DELETE FROM delivery_inbox_refresh WHERE project_id=?').run(project.id);
      ctx.store
        .statement(
          "INSERT INTO delivery_inbox_refresh(delivery_id,project_id,generation,next_check) SELECT id,?,1,0 FROM deliveries WHERE data->>'$.project_id'=? AND (? IS NULL OR id IN (SELECT value FROM json_each(?)) OR data->>'$.owner_bot_id' IS NOT NULL)",
        )
        .run(
          project.id,
          project.id,
          scope && JSON.stringify(scope),
          scope && JSON.stringify(scope),
        );
      if (scope)
        ctx.store
          .statement(
            "DELETE FROM delivery_inbox_facts WHERE project_id=? AND delivery_id NOT IN (SELECT value FROM json_each(?)) AND delivery_id NOT IN (SELECT id FROM deliveries WHERE data->>'$.owner_bot_id' IS NOT NULL)",
          )
          .run(project.id, JSON.stringify(scope));
    }
    ctx.store.event(
      'delivery.coordinator.updated',
      saved,
      project.id,
      { coordinator_id: saved.id, scope_generation: saved.scope_generation },
      c.command_id,
    );
    return saved;
  },
  'delivery.inbox.done': (ctx, p, c) => {
    const i = inputSchemas['delivery.inbox.done'].parse(c.input),
      row = currentItem(ctx, p, c, i.project_id, i.decision_id);
    revision(ctx, c, row);
    requireThat(
      row.status === 'open' && !pendingFact(ctx, row.delivery_id),
      'revision_conflict',
      'The decision changed. Refresh the inbox.',
    );
    return withRead(ctx, resolve(ctx, row, 'user', p.id, c));
  },
  'delivery.inbox.read': (ctx, p, c) => {
    const i = inputSchemas['delivery.inbox.read'].parse(c.input),
      row = currentItem(ctx, p, c, i.project_id, i.decision_id);
    revision(ctx, c, row);
    if (
      ctx.store
        .statement(
          'INSERT INTO delivery_inbox_reads(decision_id,at) VALUES(?,?) ON CONFLICT DO NOTHING',
        )
        .run(row.id, ctx.store.now()).changes
    )
      changed(ctx, row, c.command_id);
    return withRead(ctx, row);
  },
};
async function syncWork(ctx: ControlContext, work: string, projectId: string, generation: number) {
  const d = ctx.store.get<Delivery>('deliveries', work),
    p = ctx.store.get<Project>('projects', projectId),
    coordinator = ctx.store.get<DeliveryCoordinator>('delivery_coordinators', projectId);
  if (
    !d ||
    !p ||
    d.project_id !== projectId ||
    p.removed_at !== undefined ||
    (!d.owner_bot_id && (!coordinator || !includes(coordinator, work)))
  ) {
    ctx.store.transaction(() => {
      ctx.store.statement('DELETE FROM delivery_inbox_refresh WHERE delivery_id=?').run(work);
      ctx.store.statement('DELETE FROM delivery_inbox_facts WHERE delivery_id=?').run(work);
    });
    return;
  }
  const v = await buildDeliveryView(ctx, p, d);
  if (ctx.closing) return;
  ctx.store.transaction(() => {
    const current = ctx.store.get<DeliveryCoordinator>('delivery_coordinators', projectId);
    if (
      (!ctx.store.get<Delivery>('deliveries', work)?.owner_bot_id &&
        (!current ||
          current.scope_generation !== coordinator?.scope_generation ||
          !includes(current, work))) ||
      ctx.store.get<Project>('projects', projectId)?.revision !== p.revision ||
      ctx.store
        .statement('SELECT generation FROM delivery_inbox_refresh WHERE delivery_id=?')
        .get(work)?.generation !== generation
    )
      return;
    const now = ctx.store.now(),
      rows = ctx.store
        .statement(
          'SELECT seq,delivery,source_table,source FROM delivery_inbox_facts WHERE delivery_id=? ORDER BY seq LIMIT 128',
        )
        .all(work);
    const active = live(ctx, v);
    const added = new Set<string>();
    for (const r of rows) {
      const snap = JSON.parse(String(r.source)) as Snapshot,
        meta = JSON.parse(String(r.delivery)) as Summary & { id: string };
      meta.delivery_id = meta.id;
      const table = r.source_table as Source,
        kind = snapshotKind(table, snap, meta);
      if (kind) {
        if (meta.contract_version !== snap.contract_version) {
          const archived = ctx.store
            .statement(
              "SELECT data->>'$.accepted.at' AS at FROM delivery_contract_versions WHERE delivery_id=? AND version=?",
            )
            .get(work, snap.contract_version);
          meta.contract_accepted_at = typeof archived?.at === 'number' ? archived.at : null;
        }
        const historical = draft(
          { ...summary(d), ...meta, contract_version: snap.contract_version },
          table,
          snap,
          kind,
          now,
        );
        if (!ctx.store.get('delivery_inbox_decisions', historical.id) && save(ctx, historical))
          added.add(historical.id);
      }
    }
    for (const item of active) if (save(ctx, item)) added.add(item.id);
    const fresh = active.filter((item) => added.has(item.id));
    const open = ctx.store
      .statement(
        "SELECT data FROM delivery_inbox_decisions WHERE data->>'$.delivery_id'=? AND data->>'$.status'='open'",
      )
      .all(work);
    for (const entry of open) {
      const row = JSON.parse(String(entry.data)) as Decision;
      if (!active.some((s) => s.id === row.id)) {
        const updated = ctx.store.update<Decision>(
          'delivery_inbox_decisions',
          {
            ...row,
            status: 'superseded',
            next_actor: null,
            actions: [],
            superseded_at: now,
            ...(active[0] && { superseded_by: active[0].id }),
          },
          row.revision,
        );
        changed(ctx, updated);
      }
    }
    if (fresh.length) {
      const key = `channel-inbox:${work}`,
        pending = ctx.store.get<InboxWake>('seen_cursors', key),
        current = ctx.store.must<Delivery>('deliveries', work);
      const next: InboxWake = {
        id: key,
        revision: pending?.revision ?? 1,
        delivery_id: work,
        progress: { stage: v.stage, head_sha: v.head_sha, revision: current.revision },
        lines: [
          ...(pending?.lines ?? []),
          ...fresh.map(
            (item) =>
              `Delivery ${current.title} has a new decision: ${item.kind}${item.head_sha ? ` at ${item.head_sha.slice(0, 7)}` : ''}.`,
          ),
        ],
      };
      if (pending) ctx.store.update('seen_cursors', next, pending.revision);
      else ctx.store.insert('seen_cursors', next);
    }
    if (rows.length)
      ctx.store
        .statement('DELETE FROM delivery_inbox_facts WHERE delivery_id=? AND seq<=?')
        .run(work, Number(rows.at(-1)!.seq));
    ctx.store
      .statement(
        'UPDATE delivery_inbox_refresh SET next_check=?,observed_generation=CASE WHEN ? THEN generation ELSE observed_generation END WHERE delivery_id=?',
      )
      .run(
        rows.length === 128 ? 0 : v.stage === 'landed' ? Number.MAX_SAFE_INTEGER : now + 15000,
        Number(rows.length < 128),
        work,
      );
  });
}
export async function advanceDeliveryInbox(ctx: ControlContext) {
  const works = ctx.store
    .statement(
      'SELECT delivery_id,project_id,generation FROM delivery_inbox_refresh WHERE next_check<=? ORDER BY next_check,rowid LIMIT 4',
    )
    .all(ctx.store.now());
  const results = await Promise.allSettled(
    works.map((row) =>
      syncWork(ctx, String(row.delivery_id), String(row.project_id), Number(row.generation)),
    ),
  );
  results.forEach((result, index) => {
    if (result.status === 'rejected' && !ctx.closing) {
      ctx.diagnostic(result.reason);
      const work = works[index]!;
      ctx.store
        .statement(
          'UPDATE delivery_inbox_refresh SET next_check=?,observed_generation=0 WHERE delivery_id=? AND generation=?',
        )
        .run(ctx.store.now() + 5000, String(work.delivery_id), Number(work.generation));
    }
  });
}
