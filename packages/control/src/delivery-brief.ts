import { requireThat, type DeliveryDispatch, type Principal, type Project } from '@pantheon/domain';
import { projectAccess, type ControlContext } from './context.js';
import { readProjectDeliveries } from './delivery.js';

export async function projectDeliveryBrief(
  ctx: ControlContext,
  principal: Principal,
  projectId: string,
) {
  requireThat(
    principal.role === 'user' || principal.role === 'personal',
    'permission_denied',
    'Delivery status requires a user or personal agent',
  );
  projectAccess(ctx, principal, projectId, 'project.delivery_brief');
  const project = ctx.store.must<Project>('projects', projectId);
  requireThat(project.removed_at === undefined, 'not_found', 'Project was removed');
  const asOf = ctx.store.now();
  const limit = 25;
  const views = await readProjectDeliveries(ctx, project, limit + 1);
  const lastDispatch = ctx.store.statement(
    "SELECT data FROM delivery_dispatches WHERE data->>'$.delivery_id'=? AND data->>'$.project_id'=? ORDER BY rowid DESC LIMIT 1",
  );
  return {
    project_id: projectId,
    as_of: asOf,
    has_more: views.length > limit,
    deliveries: views.slice(0, limit).map((view) => {
      const { delivery } = view;
      const data = lastDispatch.get(delivery.id, projectId)?.data;
      const dispatch =
        typeof data === 'string' ? (JSON.parse(data) as DeliveryDispatch) : undefined;
      const landed = view.landings.find((attempt) => attempt.state === 'landed');
      const h = view.handoffs?.[0];
      const watch = view.watches?.[0];
      return {
        id: delivery.id,
        title: delivery.title,
        branch: delivery.branch,
        target_branch: delivery.target_branch,
        writer: delivery.writer,
        reviewer: delivery.reviewer,
        contract_version: delivery.contract?.version ?? 0,
        accepted_at: delivery.contract?.accepted?.at ?? null,
        stage: view.stage,
        next_actor: view.next_actor,
        watch: watch
          ? {
              id: watch.id,
              state: watch.state,
              reason: watch.reason ?? null,
              dispatch_id: watch.dispatch_id ?? null,
              dispatch_state: watch.dispatch_state ?? null,
              review_id: watch.review_id ?? null,
              observed_head_sha: watch.observed_head_sha ?? null,
              expires_at: watch.expires_at,
            }
          : null,
        next_session_id: view.next_session_id ?? null,
        handoff: h
          ? {
              id: h.id,
              session_id: h.session_id,
              contract_version: h.contract_version,
              state: h.state,
              reply: h.reply ?? null,
              reply_at: h.reply_at ?? null,
              delivered_at: h.delivered_at ?? null,
              recalled_at: h.recalled_at ?? null,
            }
          : null,
        reason: view.reason,
        head_sha: view.head_sha,
        target_sha: landed?.to_sha ?? view.target_sha,
        review_id: view.review_id,
        landing_id: landed?.id ?? view.landings[0]?.id ?? null,
        dispatch: dispatch
          ? {
              id: dispatch.id,
              state: dispatch.state,
              reason: dispatch.reason ?? null,
              head_sha: dispatch.head_sha,
              review_id: dispatch.review_id ?? null,
            }
          : null,
      };
    }),
  };
}
