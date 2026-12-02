import type { Approval, Session } from '@pantheon/domain';
import type { ControlContext } from './context.js';
import { latestEvent, stuckMerge } from './needs-you-item.js';
import { advanceQueuedHandoffs } from './session.js';
import { finishStops } from './workbench-session-stop.js';

const ESCALATION_MS = 10 * 60_000;

export function tickSessions(ctx: ControlContext): void {
  finishStops(ctx);
  advanceQueuedHandoffs(ctx);
  for (const session of ctx.store.list<Session>('sessions')) {
    const progress = stuckMerge(ctx, session);
    if (
      progress &&
      (latestEvent(ctx, session.id, 'session.merge_stuck')?.sequence ?? 0) < progress.sequence
    )
      ctx.store.event('session.merge_stuck', session, session.project_id, {});
  }
  for (const approval of ctx.store.list<Approval>('approvals')) {
    const waited = ctx.store.now() - approval.created_at;
    if (
      approval.kind !== 'permission' ||
      approval.state !== 'pending' ||
      waited <= ESCALATION_MS ||
      latestEvent(ctx, approval.id, 'approval.escalated')
    )
      continue;
    ctx.store.event('approval.escalated', approval, approval.project_id, { waited_ms: waited });
  }
}
