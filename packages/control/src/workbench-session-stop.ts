import { realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
  DomainError,
  requireThat,
  type Approval,
  type ChangeStory,
  type ProjectBaseline,
  type Review,
  type Session,
  type SessionComment,
  type SessionTurn,
  type Visual,
  type Workspace,
} from '@pantheon/domain';
import { realTarget } from '@pantheon/adapters';
import {
  inside,
  nativeSessionsDirectory,
  rollbackTransaction,
  type ControlContext,
} from './context.js';
import { failWorkbenchTurns } from './provisioning.js';
import { nativeTurnActive, sessionEnded, unsnooze } from './session.js';
import { cancelProvisioning } from './workspace.js';
import { forgetWorktreeReads } from './workbench-worktree-reads.js';
import {
  afterCommit,
  attachmentsDirectory,
  closeNativeProcesses,
  nativeKeys,
  runningGates,
} from './workbench-session-common.js';

/** The caller owns the transaction; the session's native process has ended. */
export function discardSession(
  ctx: ControlContext,
  sessionId: string,
  cause: string,
  remove = true,
): Session {
  unsnooze(ctx, sessionId, 'session_ended', cause);
  const current = ctx.store.must<Session>('sessions', sessionId);
  const next = ctx.store.update(
    'sessions',
    { ...current, state: 'closed' as const, outcome: 'discarded' as const, merge: undefined },
    current.revision,
  );
  ctx.store.event('session.discarded', next, next.project_id, {}, cause);
  if (next.workspace_id) forgetWorktreeReads(next.workspace_id);
  // The folder of a folder session is the user's own checkout.
  if (
    remove &&
    next.workspace_id &&
    ctx.store.must<Workspace>('workspaces', next.workspace_id).kind !== 'in_place'
  )
    ctx.store.enqueue('workspace.remove', {
      workspace_id: next.workspace_id,
      reason: 'discarded',
    });
  return next;
}

/**
 * Discards the worktree session; one with a native process keeps the stop on its row and is
 * discarded once the process confirms it stopped, by recovery when the daemon restarts first.
 */
export function stopWorktreeSession(
  ctx: ControlContext,
  session: Session,
  stop: { reason: string; by: 'user' | 'agent' },
  cause: string,
): Session {
  // A merge may already have moved the source; it records its own result.
  requireThat(
    session.merge?.state !== 'running',
    'merge_in_progress',
    'Wait for the merge of the session to end',
  );
  const marked = ctx.store.update(
    'sessions',
    { ...session, stop_requested: { ...stop, at: ctx.store.now() } },
    session.revision,
  );
  ctx.store.event(
    'session.stop_requested',
    marked,
    marked.project_id,
    marked.stop_requested,
    cause,
  );
  const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id!);
  if (['queued', 'running'].includes(workspace.provisioning?.state ?? '')) {
    // Provisioning removes the worktree once its cancellation has stopped Git.
    cancelProvisioning(ctx, workspace, cause);
    failWorkbenchTurns(ctx, marked, 'Session discarded');
    return discardSession(ctx, session.id, cause, false);
  }
  if (!nativeKeys(ctx, session.id).length) {
    // Nothing can confirm the end of a process a restart left without a stored identity; the user discards it.
    if (
      session.state === 'reconciling' &&
      !session.process_identity &&
      !nativeTurnActive(ctx, session) &&
      stop.by === 'user'
    ) {
      failWorkbenchTurns(ctx, marked, 'Session discarded');
      return discardSession(ctx, session.id, cause);
    }
    // A process still starting is closed by finishStops, one a restart left by reconcile.
    if (
      session.state === 'reconciling' ||
      session.process_identity ||
      nativeTurnActive(ctx, session)
    )
      return marked;
    failWorkbenchTurns(ctx, marked, 'Session discarded');
    return discardSession(ctx, session.id, cause);
  }
  closeStopped(ctx, session.id, cause);
  return marked;
}

// Sessions whose stop is closing their native processes.
const stopsClosing = new WeakMap<ControlContext, Set<string>>();

/** Closes the stopped session's native processes once the command commits, then discards it. */
function closeStopped(ctx: ControlContext, sessionId: string, cause: string): void {
  let closing = stopsClosing.get(ctx);
  if (!closing) stopsClosing.set(ctx, (closing = new Set()));
  closing.add(sessionId);
  const failed = (error: string): void => {
    const current = ctx.store.must<Session>('sessions', sessionId);
    ctx.store.event('session.discard_failed', current, current.project_id, { error }, cause);
  };
  // A rolled-back command, or a stop that has ended since, leaves the session and its process be.
  const committed = afterCommit(ctx);
  const stopping = () => {
    const current = ctx.store.get<Session>('sessions', sessionId);
    return committed() && !!current?.stop_requested && !current.outcome;
  };
  // The worktree is removed only after its native process has closed.
  const completion = Promise.resolve()
    .then(() => (stopping() ? closeNativeProcesses(ctx, sessionId) : undefined))
    .then(
      (closed) =>
        rollbackTransaction(ctx, () => {
          if (closed === undefined || !stopping()) return;
          if (!closed) failed('The native process did not confirm it stopped');
          else discardStopped(ctx, sessionId, cause);
        }),
      (error: unknown) => ctx.store.transaction(() => failed(String(error))),
    )
    .finally(() => {
      closing.delete(sessionId);
      ctx.completions.delete(completion);
      ctx.changed();
    });
  ctx.completions.add(completion);
}

/**
 * Carries on each stop that could not finish when it was asked: closes a process that has
 * started since, and discards a session whose retried close has since confirmed it stopped.
 */
export function finishStops(ctx: ControlContext): void {
  const closing = stopsClosing.get(ctx);
  for (const session of ctx.store.list<Session>('sessions')) {
    if (
      !session.stop_requested ||
      session.outcome ||
      session.state === 'reconciling' ||
      session.stop_pending ||
      closing?.has(session.id)
    )
      continue;
    const keys = nativeKeys(ctx, session.id);
    if (keys.length) {
      if (!keys.some((key) => ctx.cancelling.has(key))) closeStopped(ctx, session.id, '');
    } else if (!session.process_identity && !nativeTurnActive(ctx, session))
      discardStopped(ctx, session.id, '');
  }
}

export const DELETE_REASON = 'Deleted by the user';

/** Discards the stopped session and removes it, or for a delete no longer admitted keeps it without its stop. */
export function discardStopped(ctx: ControlContext, sessionId: string, cause: string): void {
  const current = ctx.store.must<Session>('sessions', sessionId);
  // A main agent's close can carry any reason; only the user deletes.
  if (current.stop_requested?.reason !== DELETE_REASON || current.stop_requested.by !== 'user') {
    failWorkbenchTurns(ctx, current, 'Session discarded');
    discardSession(ctx, sessionId, cause);
    return;
  }
  try {
    admitDelete(ctx, current);
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    const { stop_requested: _, ...rest } = current;
    const kept = ctx.store.update<Session>('sessions', rest, current.revision);
    ctx.store.event(
      'session.delete_failed',
      kept,
      kept.project_id,
      { error: error.message },
      cause,
    );
    return;
  }
  const next = discardSession(ctx, sessionId, cause);
  deleteSessionRows(ctx, next, next.title ?? '', cause);
}

/** Removes the finished baseline conversation while retaining the project's assessment. */
export function discardBaselineSession(
  ctx: ControlContext,
  session: Session,
  cause: string,
): Session {
  requireThat(
    sessionEnded(ctx, session.id) &&
      session.merge?.state !== 'running' &&
      !runningGates(ctx).has(session.id),
    'resource_busy',
    'Wait for the baseline session to end',
  );
  if (session.workspace_id) {
    const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id);
    requireThat(
      !['queued', 'running'].includes(workspace.provisioning?.state ?? ''),
      'resource_busy',
      'Wait for the baseline worktree to finish provisioning',
    );
  }
  const baseline = ctx.store.must<ProjectBaseline>(
    'project_baselines',
    session.baseline!.baseline_id,
  );
  const nextBaseline = ctx.store.update<ProjectBaseline>(
    'project_baselines',
    {
      ...baseline,
      session_id: undefined,
      ...(baseline.state === 'running' ? { state: 'failed', reason: 'baseline_missing' } : {}),
    },
    baseline.revision,
  );
  if (baseline.state === 'running')
    ctx.store.event(
      'project.baseline_failed',
      nextBaseline,
      session.project_id,
      {
        reason: nextBaseline.reason,
      },
      cause,
    );
  const next = discardSession(ctx, session.id, cause);
  for (const turn of ctx.store.list<SessionTurn>('session_turns')) {
    if (turn.session_id !== session.id) continue;
    for (const job of ctx.store.pending()) {
      if (job.kind === 'session.turn' && JSON.parse(job.payload).turn_id === turn.id)
        ctx.store.mark(job.id, 'done');
    }
    ctx.store.remove('session_turns', turn.id, turn.revision);
  }
  for (const approval of ctx.store.list<Approval>('approvals'))
    if (approval.session_id === session.id)
      ctx.store.remove('approvals', approval.id, approval.revision);
  ctx.revokeSessionCredential?.(session.id);
  ctx.store.remove('sessions', next.id, next.revision);
  ctx.store.detachProjectIntroSession(next.id);
  return next;
}

/** The reviewer and change story sessions that worked on the session's changes. */
function helperSessions(ctx: ControlContext, sessionId: string): Session[] {
  const reviews = new Set(
      ctx.store
        .list<Review>('reviews')
        .filter((review) => review.session_id === sessionId)
        .map((review) => review.id),
    ),
    stories = new Set(
      ctx.store
        .list<ChangeStory>('change_stories')
        .filter((story) => story.workbench_session_id === sessionId)
        .map((story) => story.id),
    );
  return ctx.store
    .list<Session>('sessions')
    .filter(
      (session) =>
        (session.review_id && reviews.has(session.review_id)) ||
        (session.change_story && stories.has(session.change_story.story_id)),
    );
}

/** Refuses deleting the session while something still holds it. */
export function admitDelete(ctx: ControlContext, session: Session): void {
  requireThat(
    session.outcome !== 'merged',
    'invalid_state',
    'A merged session can only be archived',
  );
  requireThat(
    session.merge?.state !== 'running' && !runningGates(ctx).has(session.id),
    'resource_busy',
    'Wait for the merge or the gate run of the session to end',
  );
  requireThat(
    ctx.store
      .list<Review>('reviews')
      .every((review) => review.session_id !== session.id || review.state !== 'running') &&
      ctx.store
        .list<ChangeStory>('change_stories')
        .every((story) => story.workbench_session_id !== session.id || story.state !== 'running') &&
      helperSessions(ctx, session.id).every((helper) => sessionEnded(ctx, helper.id)),
    'resource_busy',
    'Wait for the reviews and change stories of the session to end',
  );
  // Without a handle only a confirmed stop proves the process gone.
  requireThat(
    session.state !== 'reconciling' &&
      (nativeKeys(ctx, session.id).length > 0 ||
        (!nativeTurnActive(ctx, session) && !session.stop_pending && !session.process_identity)),
    'resource_busy',
    'Wait for the native process of the session to start, stop or be reconciled',
  );
}

/** Managed native history lies in native-sessions beside the artifacts, in the daemon's data directory. */
function removeNativeHistory(ctx: ControlContext, directories: (string | undefined)[]): void {
  let root: string;
  try {
    root = realpathSync(nativeSessionsDirectory(ctx));
  } catch {
    return;
  }
  // Sessions of one project and runtime share one directory.
  const used = ctx.store.list<Session>('sessions').flatMap((s) => {
    if (!s.native_state_dir) return [];
    try {
      return [realTarget(s.native_state_dir)];
    } catch {
      return [path.resolve(s.native_state_dir)];
    }
  });
  for (const directory of new Set(directories)) {
    if (!directory) continue;
    let target: string;
    try {
      target = realpathSync(directory);
    } catch {
      continue;
    }
    if (
      target !== root &&
      inside(root, target) &&
      !used.some((other) => inside(target, other) || inside(other, target))
    )
      removeAfterCommit(ctx, target);
  }
}

/** Removes the path once the running transaction, which keeps a rollback list, commits. */
function removeAfterCommit(ctx: ControlContext, target: string): void {
  const committed = afterCommit(ctx);
  queueMicrotask(() => {
    if (!committed()) return;
    try {
      rmSync(target, { recursive: true, force: true });
    } catch {
      // The delete has committed; a folder that cannot be removed stays behind.
    }
  });
}

/**
 * The caller owns the transaction and has ended the session. Removes the session, its turns,
 * approvals, comments, reviews, change stories and their sessions, its queued work, uploads and
 * native history; the events and the workspace row stay.
 */
export function deleteSessionRows(
  ctx: ControlContext,
  session: Session,
  title: string,
  cause: string,
): void {
  const removed = [session, ...helperSessions(ctx, session.id)],
    ids = new Set(removed.map((s) => s.id));
  const turns = ctx.store
    .list<SessionTurn>('session_turns')
    .filter((turn) => ids.has(turn.session_id));
  const turnIds = new Set(turns.map((turn) => turn.id)),
    uploads = new Set(turns.flatMap((turn) => turn.attachments?.map((a) => a.id) ?? []));
  for (const job of ctx.store.pending()) {
    const payload = JSON.parse(job.payload) as { turn_id?: string; session_id?: string };
    if (turnIds.has(payload.turn_id ?? '') || ids.has(payload.session_id ?? ''))
      ctx.store.mark(job.id, 'done');
  }
  for (const turn of turns) ctx.store.remove('session_turns', turn.id, turn.revision);
  for (const approval of ctx.store.list<Approval>('approvals'))
    if (ids.has(approval.session_id ?? ''))
      ctx.store.remove('approvals', approval.id, approval.revision);
  for (const timer of ctx.store.list<{ id: string; revision: number; subject_id: string }>(
    'timers',
  ))
    if (ids.has(timer.subject_id)) ctx.store.remove('timers', timer.id, timer.revision);
  for (const comment of ctx.store.list<SessionComment>('session_comments'))
    if (ids.has(comment.session_id))
      ctx.store.remove('session_comments', comment.id, comment.revision);
  for (const review of ctx.store.list<Review>('reviews'))
    if (review.session_id === session.id) ctx.store.remove('reviews', review.id, review.revision);
  for (const story of ctx.store.list<ChangeStory>('change_stories'))
    if (story.workbench_session_id === session.id)
      ctx.store.remove('change_stories', story.id, story.revision);
  for (const visual of ctx.store.list<Visual>('visuals')) {
    if (!ids.has(visual.session_id ?? '')) continue;
    if (visual.pin)
      ctx.store.saveVisual({ ...visual, session_id: null, updated_at: ctx.store.now() });
    else ctx.store.remove('visuals', visual.id, visual.revision);
  }
  for (const sessionId of ids) ctx.store.detachProjectIntroSession(sessionId);
  for (const each of removed) {
    ctx.revokeSessionCredential?.(each.id);
    // A baseline session's discard has already removed its row.
    const row = ctx.store.get<Session>('sessions', each.id);
    if (row) ctx.store.remove('sessions', row.id, row.revision);
    if (each.workspace_id) forgetWorktreeReads(each.workspace_id);
  }
  ctx.store.event('session.deleted', session, session.project_id, { title }, cause);
  // Files go last, once every refusal above has passed.
  const kept = new Set(
    ctx.store
      .list<SessionTurn>('session_turns')
      .flatMap((turn) => turn.attachments?.map((a) => a.id) ?? []),
  );
  for (const upload of uploads)
    if (/^[A-Za-z0-9-]+$/.test(upload) && !kept.has(upload))
      removeAfterCommit(ctx, path.join(attachmentsDirectory(ctx, session.project_id), upload));
  removeNativeHistory(
    ctx,
    removed.map((s) => s.native_state_dir),
  );
  // A folder session continued a native session that stays the user's.
  if (
    session.workspace_id &&
    ctx.store.must<Workspace>('workspaces', session.workspace_id).kind === 'in_place'
  ) {
    const committed = afterCommit(ctx);
    queueMicrotask(() => {
      if (committed()) ctx.trace?.release(session.id);
    });
  }
}
