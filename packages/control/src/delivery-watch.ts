import { resolveInboxAction } from './delivery-inbox.js';
import {
  DomainError,
  id,
  requireThat,
  type Delivery,
  type DeliveryWatch,
  type Principal,
  type Project,
} from '@pantheon/domain';
import { inputSchemas, type Command } from '@pantheon/protocol';
import {
  revision,
  userOnly,
  projectAccess,
  type ControlContext,
  type Handlers,
  type Preparers,
} from './context.js';
import { deliveryRead } from './delivery.js';
import type { StoredHandoff } from './delivery-handoff-state.js';
import { readAcceptedWriterCheckout, validateAcceptedWriter } from './delivery-handoff.js';
import { cancelWatchDispatch, insertReviewDispatch } from './delivery-dispatch.js';
import { publicWatch, type StoredWatch } from './delivery-watch-state.js';
import { mergeBase } from './merge-preview.js';
import { runGit } from './git.js';

const week = 7 * 24 * 60 * 60 * 1000;
const bounds = { timeout_ms: 5000, max_buffer: 8192 };
function direct(p: Principal, c: Command) {
  userOnly(p);
  requireThat(
    !c.from_session_id,
    'permission_denied',
    'Watching a branch requires a direct user request.',
  );
}
function watchContract(
  ctx: ControlContext,
  w: Pick<
    StoredWatch,
    | 'delivery_id'
    | 'project_id'
    | 'root'
    | 'branch'
    | 'target_branch'
    | 'contract_version'
    | 'reviewer'
    | 'handoff_id'
    | 'session_id'
  >,
) {
  const d = ctx.store.must<Delivery>('deliveries', w.delivery_id);
  const project = ctx.store.must<Project>('projects', w.project_id);
  requireThat(
    d.project_id === w.project_id &&
      project.removed_at === undefined &&
      project.roots.includes(w.root) &&
      d.root === w.root &&
      d.branch === w.branch &&
      d.target_branch === w.target_branch,
    'watch_workspace_changed',
    'The watched repository has changed.',
  );
  requireThat(
    d.contract?.accepted && d.contract.version === w.contract_version && d.reviewer === w.reviewer,
    'watch_contract_changed',
    'The signed contract or reviewer changed.',
  );
  const h = ctx.store.must<StoredHandoff>('delivery_handoffs', w.handoff_id);
  const latest = ctx.store
    .statement(
      "SELECT id FROM delivery_handoffs WHERE data->>'$.delivery_id'=? ORDER BY rowid DESC LIMIT 1",
    )
    .get(d.id);
  requireThat(
    latest?.id === h.id && h.session_id === w.session_id,
    'watch_handoff_changed',
    'The writer handoff was replaced.',
  );
  validateAcceptedWriter(ctx, d, h);
  return { d, h };
}
function latestReview(ctx: ControlContext, d: Delivery) {
  return Number(
    ctx.store
      .statement(
        "SELECT coalesce(max(rowid),0) AS n FROM reviews WHERE data->>'$.delivery_id'=? AND data->>'$.project_id'=?",
      )
      .get(d.id, d.project_id)?.n,
  );
}
function guardAttempts(
  ctx: ControlContext,
  w: StoredWatch,
  d: Delivery,
  base?: string,
  head?: string,
) {
  requireThat(
    latestReview(ctx, d) <= w.after_review_rowid,
    'watch_already_reviewed',
    'Another request started a review for this delivery.',
  );
  if (base && head)
    requireThat(
      !ctx.store
        .statement(
          "SELECT 1 FROM reviews WHERE data->>'$.delivery_id'=? AND data->>'$.project_id'=? AND data->>'$.range.from_sha'=? AND data->>'$.range.to_sha'=? AND data->>'$.delivery_contract_version'=? LIMIT 1",
        )
        .get(d.id, d.project_id, base, head, w.contract_version),
      'watch_already_reviewed',
      'A prior review already covered this delivery range.',
    );
  requireThat(
    !ctx.store
      .statement(
        "SELECT 1 FROM delivery_dispatches WHERE data->>'$.delivery_id'=? AND data->>'$.state' IN ('queued','dispatched','acknowledged') LIMIT 1",
      )
      .get(d.id),
    'watch_review_conflict',
    'Another review dispatch is active.',
  );
  requireThat(
    !ctx.store
      .statement(
        "SELECT 1 FROM landings WHERE data->>'$.delivery_id'=? AND data->>'$.state' IN ('queued','running','landed') LIMIT 1",
      )
      .get(d.id),
    'watch_delivery_closed',
    'This delivery is landing or has already landed.',
  );
}
function change(ctx: ControlContext, w: StoredWatch, fields: Partial<StoredWatch>, cause: string) {
  const updated = ctx.store.update('delivery_watches', { ...w, ...fields }, w.revision);
  const result = publicWatch(updated);
  ctx.store.event(`delivery.watch.${result.state}`, updated, w.project_id, result, cause);
  return result;
}

export const deliveryWatchPreparers: Preparers = {
  'delivery.watch.arm': async (ctx, p, c) => {
    direct(p, c);
    const input = inputSchemas['delivery.watch.arm'].parse(c.input);
    const d = ctx.store.must<Delivery>('deliveries', input.delivery_id);
    projectAccess(ctx, p, d.project_id, c.type);
    revision(ctx, c, d);
    const h = ctx.store.must<StoredHandoff>('delivery_handoffs', input.handoff_id);
    const now = ctx.store.now();
    const watch: StoredWatch = {
      id: id(),
      revision: 1,
      state: 'armed',
      project_id: d.project_id,
      delivery_id: d.id,
      root: d.root,
      branch: d.branch,
      target_branch: d.target_branch,
      contract_version: input.contract_version,
      session_id: h.session_id,
      handoff_id: h.id,
      reviewer: d.reviewer,
      requested_by: p.id,
      armed_at: now,
      expires_at: input.expires_at,
      armed_source_sha: input.expected_head,
      armed_target_sha: input.expected_target,
      after_review_rowid: latestReview(ctx, d),
    };
    requireThat(
      input.expires_at > now && input.expires_at - now <= week,
      'invalid_input',
      'Choose an expiry within the next seven days.',
    );
    watchContract(ctx, watch);
    const [v, git] = await Promise.all([
      deliveryRead(ctx, p, d.id),
      readAcceptedWriterCheckout(ctx, d, h),
    ]);
    requireThat(
      git.head === input.expected_head &&
        git.target === input.expected_target &&
        v.head_sha === git.head &&
        v.target_sha === git.target,
      'revision_conflict',
      'Refresh the source and target before authorizing.',
    );
    requireThat(
      v.can_arm_watch &&
        v.next_session_id === h.session_id &&
        h.expected_head === git.head &&
        h.expected_target === git.target &&
        (h.review_id ?? null) === v.review_id,
      'invalid_state',
      'Authorize a current accepted writer handoff.',
    );
    return (ctx, p, c) => {
      direct(p, c);
      const { d: current } = watchContract(ctx, watch);
      revision(ctx, c, current);
      requireThat(
        ctx.store.now() < watch.expires_at,
        'watch_expired',
        'The authorization has expired.',
      );
      guardAttempts(ctx, watch, current);
      requireThat(
        !ctx.store
          .statement(
            "SELECT 1 FROM delivery_watches WHERE data->>'$.delivery_id'=? AND data->>'$.state'='armed' LIMIT 1",
          )
          .get(current.id),
        'resource_busy',
        'This work already has an armed watch.',
      );
      resolveInboxAction(ctx, p, c, current, input, 'watch', watch.id);
      ctx.store.insert('delivery_watches', watch);
      const result = publicWatch(watch);
      ctx.store.event('delivery.watch.armed', watch, current.project_id, result, c.command_id);
      return result;
    };
  },
};

export const deliveryWatchHandlers: Handlers = {
  'delivery.watch.cancel': (ctx, p, c) => {
    direct(p, c);
    const { watch_id } = inputSchemas['delivery.watch.cancel'].parse(c.input);
    const watch = ctx.store.must<StoredWatch>('delivery_watches', watch_id);
    projectAccess(ctx, p, watch.project_id, c.type);
    revision(ctx, c, watch);
    if (watch.state === 'cancelled') return publicWatch(watch);
    if (watch.state === 'consumed' && watch.dispatch_id)
      cancelWatchDispatch(ctx, watch.id, watch.dispatch_id, c.command_id);
    else requireThat(watch.state === 'armed', 'invalid_state', 'This watch has already ended.');
    return change(
      ctx,
      watch,
      { state: 'cancelled', finished_at: ctx.store.now(), reason: 'watch_cancelled' },
      c.command_id,
    );
  },
};

async function hasChanges(root: string, from: string, to: string) {
  const result = await runGit(
    root,
    ['diff', '--quiet', '--no-ext-diff', '--no-textconv', from, to, '--'],
    undefined,
    true,
    bounds,
  );
  requireThat(
    result.exit_code === 0 || result.exit_code === 1,
    'watch_workspace_changed',
    'The Git patch could not be verified.',
  );
  return result.exit_code === 1;
}
async function observe(ctx: ControlContext, w: StoredWatch) {
  requireThat(ctx.store.now() < w.expires_at, 'watch_expired', 'The authorization expired.');
  const { d, h } = watchContract(ctx, w);
  guardAttempts(ctx, w, d);
  const git = await readAcceptedWriterCheckout(ctx, d, h);
  requireThat(
    git.target === w.armed_target_sha,
    'watch_target_changed',
    'The watched target moved.',
  );
  if (git.head === w.armed_source_sha) return;
  const ancestor = await runGit(
    d.root,
    ['merge-base', '--is-ancestor', w.armed_source_sha, git.head],
    undefined,
    true,
    bounds,
  );
  requireThat(
    ancestor.exit_code === 0,
    ancestor.exit_code === 1 ? 'watch_source_rewritten' : 'watch_workspace_changed',
    'Source no longer strictly descends from the watched commit.',
  );
  const base = await mergeBase(d.root, git.target, git.head, bounds);
  requireThat(base, 'watch_source_rewritten', 'The source and target have no common history.');
  if (
    !(await hasChanges(d.root, w.armed_source_sha, git.head)) ||
    !(await hasChanges(d.root, base, git.head))
  )
    return;
  return { base, head: git.head, target: git.target };
}
const errorReason = (e: unknown) => {
  if (!(e instanceof DomainError)) return 'watch_workspace_changed';
  if (
    e.code === 'handoff_writer_unavailable' ||
    e.code === 'handoff_workspace_changed' ||
    e.code === 'not_found'
  )
    return 'watch_workspace_changed';
  return e.code;
};
export async function advanceDeliveryWatches(ctx: ControlContext) {
  const rows = ctx.store
    .statement(
      "SELECT data FROM delivery_watches WHERE data->>'$.state'='armed' AND (next_check_at<=? OR data->>'$.expires_at'<=?) ORDER BY next_check_at,rowid LIMIT 8",
    )
    .all(ctx.store.now(), ctx.store.now());
  for (const row of rows) {
    if (ctx.closing) return;
    const w = JSON.parse(String(row.data)) as StoredWatch;
    let committing = false;
    try {
      const found = await observe(ctx, w);
      if (ctx.closing) return;
      committing = true;
      ctx.store.transaction(() => {
        const current = ctx.store.must<StoredWatch>('delivery_watches', w.id);
        if (current.state !== 'armed' || current.revision !== w.revision) return;
        requireThat(
          ctx.store.now() < current.expires_at,
          'watch_expired',
          'The authorization expired.',
        );
        const { d } = watchContract(ctx, current);
        guardAttempts(ctx, current, d, found?.base, found?.head);
        if (!found) {
          ctx.store
            .statement('UPDATE delivery_watches SET next_check_at=? WHERE id=?')
            .run(Math.min(current.expires_at, ctx.store.now() + 1000), w.id);
          return;
        }
        const job = insertReviewDispatch(
          ctx,
          d,
          {
            delivery_id: d.id,
            contract_version: current.contract_version,
            base_sha: found.base,
            head_sha: found.head,
          },
          current.requested_by,
          current.id,
          { watch_id: current.id, observed_target_sha: found.target },
        );
        const now = ctx.store.now();
        change(
          ctx,
          current,
          {
            state: 'consumed',
            dispatch_id: job.id,
            observed_head_sha: found.head,
            observed_target_sha: found.target,
            observed_base_sha: found.base,
            observed_at: now,
            finished_at: now,
          },
          w.id,
        );
        ctx.failpoint('watch_consumed_before_commit');
      });
    } catch (e) {
      if (committing && !(e instanceof DomainError)) {
        ctx.diagnostic(e);
        ctx.store
          .statement(
            "UPDATE delivery_watches SET next_check_at=? WHERE id=? AND data->>'$.state'='armed'",
          )
          .run(ctx.store.now() + 1000, w.id);
        continue;
      }
      const reason = errorReason(e);
      ctx.store.transaction(() => {
        const current = ctx.store.must<StoredWatch>('delivery_watches', w.id);
        if (current.state === 'armed' && current.revision === w.revision)
          change(
            ctx,
            current,
            {
              state: reason === 'watch_expired' ? 'expired' : 'failed',
              reason,
              finished_at: ctx.store.now(),
            },
            w.id,
          );
      });
    }
  }
}
