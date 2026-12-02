import {
  requireThat,
  type Delivery,
  type DeliveryDispatch,
  type DeliveryWatch,
  type Principal,
  type Project,
} from '@pantheon/domain';
import type { StoredHandoff } from './delivery-handoff-state.js';
import { projectAccess, userOnly, type ControlContext } from './context.js';

export interface StoredWatch extends DeliveryWatch {
  after_review_rowid: number;
}

export function publicWatch({ after_review_rowid, ...watch }: StoredWatch): DeliveryWatch {
  return watch;
}
function projectWatch(row: Record<string, unknown>): DeliveryWatch {
  const watch = publicWatch(JSON.parse(String(row.data)) as StoredWatch);
  if (row.dispatch_state) watch.dispatch_state = row.dispatch_state as DeliveryDispatch['state'];
  if (row.review_id) watch.review_id = String(row.review_id);
  return watch;
}
const watchRows = `SELECT w.data, d.data->>'$.state' AS dispatch_state, d.data->>'$.review_id' AS review_id
 FROM delivery_watches w LEFT JOIN delivery_dispatches d ON d.id=w.data->>'$.dispatch_id' AND d.data->>'$.watch_id'=w.id`;
export function deliveryWatches(ctx: ControlContext, d: Delivery) {
  return ctx.store
    .statement(
      watchRows +
        " WHERE w.data->>'$.delivery_id'=? AND w.data->>'$.project_id'=? ORDER BY w.rowid DESC",
    )
    .all(d.id, d.project_id)
    .map(projectWatch);
}
export function deliveryWatchRead(ctx: ControlContext, p: Principal, id: string) {
  userOnly(p);
  const row = ctx.store.statement(watchRows + ' WHERE w.id=?').get(id);
  requireThat(row, 'not_found', 'Watch not found.');
  const watch = projectWatch(row);
  projectAccess(ctx, p, watch.project_id, 'delivery.watch.read');
  requireThat(
    ctx.store.must<Project>('projects', watch.project_id).removed_at === undefined,
    'not_found',
    'Project was removed.',
  );
  return watch;
}
export function requireLiveWatchDispatch(ctx: ControlContext, job: DeliveryDispatch, d: Delivery) {
  if (!job.watch_id) return;
  const w = ctx.store.must<DeliveryWatch>('delivery_watches', job.watch_id);
  requireThat(
    w.state === 'consumed' &&
      w.dispatch_id === job.id &&
      w.delivery_id === job.delivery_id &&
      w.project_id === job.project_id &&
      w.requested_by === job.requested_by &&
      w.reviewer === job.reviewer &&
      w.contract_version === job.contract_version &&
      d.id === w.delivery_id &&
      d.root === w.root &&
      d.branch === w.branch &&
      d.target_branch === w.target_branch &&
      w.observed_head_sha === job.head_sha &&
      w.observed_base_sha === job.base_sha &&
      w.observed_target_sha === job.observed_target_sha &&
      w.armed_target_sha === job.observed_target_sha,
    'watch_scope_changed',
    'The dispatch no longer matches its consumed authorization.',
  );
  requireThat(
    ctx.store.now() < w.expires_at,
    'watch_expired',
    'The watch authorization expired before review dispatch.',
  );
  const h = ctx.store.must<StoredHandoff>('delivery_handoffs', w.handoff_id);
  const latest = ctx.store
    .statement(
      "SELECT id FROM delivery_handoffs WHERE data->>'$.delivery_id'=? ORDER BY rowid DESC LIMIT 1",
    )
    .get(d.id);
  requireThat(
    latest?.id === h.id &&
      h.delivery_id === w.delivery_id &&
      h.session_id === w.session_id &&
      h.state === 'accepted' &&
      h.reply === 'accepted' &&
      h.recalled_at === undefined,
    'watch_handoff_changed',
    'The writer handoff was recalled or changed.',
  );
  return h;
}
