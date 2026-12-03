import { tickMemory } from './memory.js';
import type { Session, SessionTurn } from '@pantheon/domain';
import { rollbackTransaction, type ControlContext } from './context.js';
import { startTurn, stopConversations } from './session.js';
import { coordinatorOutboxReady } from './delivery-coordinator.js';
import { isRuntimeHeld } from './runtime-hold.js';
import {
  deliverPermissionAnswer,
  recordAnswerDelivery,
  type PermissionAnswer,
} from './approvals.js';
import { removeWorkspace } from './workspace-removal.js';
import { runLanding } from './branch-landing.js';
import { autoMergesRead, mergeSession } from './workbench-merge.js';
import { removeReviewDirectories } from './review-removal.js';
import { runMilestoneCheck } from './milestone-check.js';
import type { MilestoneCheckJob } from './milestone-gate.js';
import { startWorkspaceProvisioning } from './provisioning.js';
import { tickChangeStories } from './change-story.js';
import { tickProjectBaselines } from './baseline.js';
import { tickSessions } from './session-tick.js';
import { tickSessionStalls } from './session-stall.js';
import { retrySpawnerNotices } from './conductor.js';
import { tickSignals } from './signals.js';
import { fireDueTimers } from './timers.js';

export async function tick(ctx: ControlContext, dispatch?: () => Promise<void>): Promise<void> {
  if (ctx.busy || ctx.closing) return;
  ctx.busy = true;
  try {
    await stopConversations(ctx);
    await autoMergesRead(ctx);
    ctx.store.transaction(() => tickProjectBaselines(ctx));
    ctx.store.transaction(() => tickChangeStories(ctx));
    rollbackTransaction(ctx, () => {
      tickSessions(ctx);
      tickSessionStalls(ctx);
    });
    for (const out of ctx.store.pending()) {
      if (ctx.closing) break;
      if (
        ctx.store.db.prepare('SELECT state FROM outbox WHERE id=?').get(out.id)?.state !== 'pending'
      )
        continue;
      const payload = JSON.parse(out.payload) as Record<string, string>;
      if (out.kind === 'workspace.provision') {
        startWorkspaceProvisioning(ctx, payload.workspace_id!);
        ctx.store.mark(out.id, 'done');
      } else if (out.kind === 'session.turn') {
        const turn = ctx.store.must<SessionTurn>('session_turns', payload.turn_id!);
        const session = ctx.store.must<Session>('sessions', turn.session_id);
        if (!coordinatorOutboxReady(ctx, turn)) continue;
        if (isRuntimeHeld(ctx, session.runtime)) continue;
        ctx.store.mark(out.id, 'sent');
        await startTurn(ctx, payload.turn_id!);
        ctx.store.mark(out.id, 'done');
      } else if (out.kind === 'session.merge') mergeSession(ctx, payload.session_id!, out.id);
      else if (out.kind === 'landing.run') runLanding(ctx, payload.landing_id!, out.id);
      else if (out.kind === 'workspace.remove')
        await removeWorkspace(ctx, payload.workspace_id!, out.id);
      else if (out.kind === 'milestone.check') {
        ctx.store.mark(out.id, 'done');
        runMilestoneCheck(ctx, payload as unknown as MilestoneCheckJob);
      } else if (out.kind === 'review.remove')
        removeReviewDirectories(ctx, payload.review_id!, out.id);
      else if (out.kind !== 'permission.answer') ctx.store.mark(out.id, 'done');
    }
    ctx.store.transaction(() => tickSignals(ctx));
    tickMemory(ctx);
    retrySpawnerNotices(ctx);
    for (const out of ctx.store.pending().filter((out) => out.kind === 'permission.answer')) {
      const payload = JSON.parse(out.payload) as PermissionAnswer;
      ctx.store.mark(out.id, 'sent');
      try {
        const receipt = await deliverPermissionAnswer(ctx, payload);
        ctx.store.mark(
          out.id,
          receipt.ok || receipt.unknown_request || receipt.refused ? 'done' : 'pending',
        );
        recordAnswerDelivery(
          ctx,
          payload,
          receipt.ok || receipt.refused
            ? undefined
            : (receipt.reason ?? 'The runtime did not accept the answer'),
        );
      } catch (error) {
        ctx.store.mark(out.id, 'pending');
        recordAnswerDelivery(ctx, payload, error instanceof Error ? error.message : String(error));
      }
    }
    if (!ctx.closing) await dispatch?.();
    if (!ctx.closing) fireDueTimers(ctx);
  } finally {
    ctx.busy = false;
    ctx.changed();
  }
}
