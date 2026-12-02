import { onDevice } from './remote-workspace.js';
import {
  DomainError,
  id,
  requireThat,
  type Approval,
  type EffortLevel,
  type HarnessAdapter,
  type Session,
  type SessionComment,
  type SessionHandle,
  type SessionSpec,
  type Workspace,
} from '@pantheon/domain';
import { inputSchemas } from '@pantheon/protocol';
import {
  projectAccess,
  revision,
  rollbackTransaction,
  sessionAdapter,
  userOnly,
  type ControlContext,
  type Handlers,
} from './context.js';
import { failWorkbenchTurns } from './provisioning.js';
import { nativeTurnActive, releaseIdleConversation, sessionEnded, unsnooze } from './session.js';
import { backendProfile } from './user-config.js';
import { cancelProvisioning } from './workspace.js';
import {
  afterCommit,
  archiveSession,
  checkPermissionMode,
  closeNativeProcesses,
  gateOperationActive,
  nativeKeys,
  refuseAdopted,
  refuseInPlace,
  sessionModel,
  ultracodeSession,
} from './workbench-session-common.js';
import {
  admitDelete,
  DELETE_REASON,
  deleteSessionRows,
  discardBaselineSession,
  discardSession,
  stopWorktreeSession,
} from './workbench-session-stop.js';
import { listedState, newestBaselineId } from './workbench-session-list.js';

function commentSession(ctx: ControlContext, sessionId: string): Session {
  const session = ctx.store.must<Session>('sessions', sessionId);
  requireThat(session.state !== 'closed' && !session.outcome, 'invalid_state', 'Session has ended');
  return session;
}

/**
 * Whether the native process runs a turn or has an input on its way to it: an idle process
 * closes only while its session is open, so a queued input would run with the old settings.
 */
function nativeTurnBusy(ctx: ControlContext, session: Session): boolean {
  return (
    nativeTurnActive(ctx, session) ||
    (session.state === 'running' &&
      [...ctx.handles.values()].some((handle) => handle.platform_session_id === session.id))
  );
}

export const workbenchSessionHandlers: Handlers = {
  'session.comment.add': (ctx, p, c) => {
    userOnly(p);
    const input = c.input as ReturnType<(typeof inputSchemas)['session.comment.add']['parse']>,
      session = commentSession(ctx, input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    revision(ctx, c);
    const comment: SessionComment = {
      id: id(),
      revision: 1,
      ...input,
      created_at: ctx.store.now(),
      state: 'open',
    };
    ctx.store.insert('session_comments', comment);
    ctx.store.event('session.comment_added', session, session.project_id, comment, c.command_id);
    return comment;
  },
  'session.comment.resolve': (ctx, p, c) => {
    userOnly(p);
    const input = c.input as ReturnType<(typeof inputSchemas)['session.comment.resolve']['parse']>,
      comment = ctx.store.must<SessionComment>('session_comments', input.comment_id),
      session = commentSession(ctx, comment.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    revision(ctx, c, comment);
    const next = ctx.store.update<SessionComment>(
      'session_comments',
      { ...comment, state: input.state },
      comment.revision,
    );
    ctx.store.event('session.comment_resolved', session, session.project_id, next, c.command_id);
    return next;
  },
  'session.comment.delete': (ctx, p, c) => {
    userOnly(p);
    const input = c.input as ReturnType<(typeof inputSchemas)['session.comment.delete']['parse']>,
      comment = ctx.store.must<SessionComment>('session_comments', input.comment_id),
      session = commentSession(ctx, comment.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    revision(ctx, c, comment);
    ctx.store.remove('session_comments', comment.id, comment.revision);
    ctx.store.event('session.comment_deleted', session, session.project_id, comment, c.command_id);
    return comment;
  },
  'session.rename': (ctx, p, c) => {
    requireThat(p.role === 'user', 'permission_denied', 'Only user can rename a session');
    const input = inputSchemas['session.rename'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    requireThat(
      !p.project_id || p.project_id === session.project_id,
      'permission_denied',
      'Session belongs to another project',
    );
    requireThat(!session.baseline, 'invalid_state', 'A baseline session cannot be renamed');
    revision(ctx, c, session);
    const next = ctx.store.update(
      'sessions',
      { ...session, title: input.title, title_source: 'user' as const },
      session.revision,
    );
    ctx.store.event('session.renamed', next, next.project_id, { title: next.title }, c.command_id);
    return next;
  },
  'session.discard': (ctx, p, c) => {
    requireThat(p.role === 'user', 'permission_denied', 'Only user can discard a session');
    const cause = c.command_id,
      input = inputSchemas['session.discard'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    requireThat(
      (session.workspace_id || session.baseline) && !session.outcome,
      'invalid_state',
      'Only a worktree or baseline session without an outcome can be discarded',
    );
    refuseAdopted(ctx, session, 'A session in the user folder cannot be discarded; delete it');
    revision(ctx, c, session);
    if (session.baseline) return discardBaselineSession(ctx, session, cause);
    return stopWorktreeSession(
      ctx,
      session,
      { reason: 'Discarded by the user', by: 'user' },
      cause,
    );
  },
  'session.pin': (ctx, p, c) => {
    requireThat(p.role === 'user', 'permission_denied', 'Only user can pin a session');
    const input = inputSchemas['session.pin'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    revision(ctx, c, session);
    if (!!session.pinned_at === input.pinned) return session;
    const { pinned_at: _, ...rest } = session;
    const next = ctx.store.update<Session>(
      'sessions',
      input.pinned ? { ...rest, pinned_at: new Date(ctx.store.now()).toISOString() } : rest,
      session.revision,
    );
    if (input.pinned)
      ctx.store.event(
        'session.pinned',
        next,
        next.project_id,
        { pinned_at: next.pinned_at },
        c.command_id,
      );
    else ctx.store.event('session.unpinned', next, next.project_id, {}, c.command_id);
    return next;
  },
  'session.snooze': (ctx, p, c) => {
    requireThat(p.role === 'user', 'permission_denied', 'Only user can snooze a session');
    const input = inputSchemas['session.snooze'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    revision(ctx, c, session);
    requireThat(
      !input.snoozed || !session.archived_at,
      'invalid_state',
      'An archived session cannot be snoozed',
    );
    if (!!session.snoozed_at === input.snoozed) return session;
    if (!input.snoozed) {
      unsnooze(ctx, session.id, 'user', c.command_id);
      return ctx.store.must<Session>('sessions', session.id);
    }
    const next = ctx.store.update<Session>(
      'sessions',
      { ...session, snoozed_at: new Date(ctx.store.now()).toISOString() },
      session.revision,
    );
    ctx.store.event(
      'session.snoozed',
      next,
      next.project_id,
      { snoozed_at: next.snoozed_at },
      c.command_id,
    );
    return next;
  },
  'session.archive': (ctx, p, c) => {
    requireThat(p.role === 'user', 'permission_denied', 'Only user can archive a session');
    const input = inputSchemas['session.archive'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    const waiting = ctx.store
      .list<Approval>('approvals')
      .filter(
        (approval) =>
          approval.kind === 'permission' &&
          approval.state === 'pending' &&
          approval.session_id === session.id,
      ).length;
    requireThat(
      (session.workspace_id || session.baseline || session.runtime_review) &&
        session.state !== 'reconciling' &&
        ['merged', 'discarded', 'failed', 'done', 'idle'].includes(
          listedState(ctx, session, waiting, newestBaselineId(ctx, session.project_id)),
        ),
      'invalid_state',
      'Only merged, discarded, failed, done, idle or ready sessions can be archived',
    );
    revision(ctx, c, session);
    return archiveSession(ctx, session.id, c.command_id);
  },
  'session.unarchive': (ctx, p, c) => {
    requireThat(p.role === 'user', 'permission_denied', 'Only user can restore a session');
    const input = inputSchemas['session.unarchive'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    revision(ctx, c, session);
    if (!session.archived_at) return session;
    const { archived_at: _, ...rest } = session;
    const next = ctx.store.update<Session>('sessions', rest, session.revision);
    ctx.store.event('session.unarchived', next, next.project_id, {}, c.command_id);
    return next;
  },
  'session.delete': (ctx, p, c) => {
    requireThat(p.role === 'user', 'permission_denied', 'Only user can delete a session');
    const cause = c.command_id,
      input = inputSchemas['session.delete'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    requireThat(
      session.workspace_id || session.baseline || session.intro || session.runtime_review,
      'invalid_state',
      'Only a worktree, baseline, introduction or runtime analysis session can be deleted',
    );
    admitDelete(ctx, session);
    revision(ctx, c, session);
    const title = session.title ?? '';
    if (session.intro || session.runtime_review) {
      requireThat(
        sessionEnded(ctx, session.id),
        'resource_busy',
        session.intro
          ? 'Wait for the introduction session to end'
          : 'Wait for the runtime analysis to end',
      );
      deleteSessionRows(ctx, session, title, cause);
      return session;
    }
    if (session.baseline) {
      deleteSessionRows(ctx, discardBaselineSession(ctx, session, cause), title, cause);
      return session;
    }
    if (session.outcome) {
      deleteSessionRows(ctx, session, title, cause);
      return session;
    }
    const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id!);
    if (['queued', 'running'].includes(workspace.provisioning?.state ?? '')) {
      cancelProvisioning(ctx, workspace, cause);
      failWorkbenchTurns(ctx, session, 'Session deleted');
      // The removal waits for provisioning to stop, when no session row is left to ask for it.
      ctx.store.enqueue('workspace.remove', { workspace_id: workspace.id, reason: 'discarded' });
      deleteSessionRows(ctx, discardSession(ctx, session.id, cause, false), title, cause);
      return session;
    }
    if (!nativeKeys(ctx, session.id).length) {
      deleteSessionRows(ctx, discardSession(ctx, session.id, cause), title, cause);
      return session;
    }
    // As with discard, the worktree is removed only after its native process has closed. The stop
    // on the row refuses new input meanwhile, and finishStops or recovery finishes the delete.
    const stop = { reason: DELETE_REASON, by: 'user' as const, at: ctx.store.now() };
    ctx.store.update('sessions', { ...session, stop_requested: stop }, session.revision);
    const failed = (error: string): void => {
      const current = ctx.store.must<Session>('sessions', session.id);
      ctx.store.event('session.delete_failed', current, current.project_id, { error }, cause);
    };
    // A rolled-back command leaves the session and its process as they were.
    const committed = afterCommit(ctx);
    const completion = Promise.resolve()
      .then(() => (committed() ? closeNativeProcesses(ctx, session.id) : undefined))
      .then(
        (closed) =>
          rollbackTransaction(ctx, () => {
            const current = ctx.store.get<Session>('sessions', session.id);
            if (closed === undefined || !current) return;
            if (!closed) return failed('The native process did not confirm it stopped');
            // What the command checked may have changed while the process closed.
            try {
              admitDelete(ctx, current);
            } catch (error) {
              if (!(error instanceof DomainError)) throw error;
              // A stop left on the row would have finishStops discard the session after all.
              if (JSON.stringify(current.stop_requested) === JSON.stringify(stop)) {
                const { stop_requested: _, ...rest } = current;
                ctx.store.update<Session>('sessions', rest, current.revision);
              }
              return failed(error.message);
            }
            deleteSessionRows(
              ctx,
              current.outcome ? current : discardSession(ctx, session.id, cause),
              title,
              cause,
            );
          }),
        (error: unknown) => ctx.store.transaction(() => failed(String(error))),
      )
      .finally(() => {
        ctx.completions.delete(completion);
        ctx.changed();
      });
    ctx.completions.add(completion);
    return session;
  },
  'session.gates.cancel': (ctx, p, c) => {
    requireThat(
      p.role === 'user' && !p.session_id,
      'permission_denied',
      'Only user can cancel the session gates',
    );
    const input = inputSchemas['session.gates.cancel'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    revision(ctx, c, session);
    requireThat(gateOperationActive(session), 'invalid_state', 'No explicit gate run is active');
    if (session.gate_run!.state === 'cancelling') return session;
    const next = ctx.store.update(
      'sessions',
      { ...session, gate_run: { ...session.gate_run!, state: 'cancelling' as const } },
      session.revision,
    );
    ctx.store.event(
      'session.gate_run_cancel_requested',
      next,
      next.project_id,
      { run_id: next.gate_run!.id },
      c.command_id,
    );
    return next;
  },
  'session.merge.cancel': (ctx, p, c) => {
    requireThat(
      p.role === 'user' && !p.session_id,
      'permission_denied',
      'Only user can cancel a merge',
    );
    const input = inputSchemas['session.merge.cancel'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    revision(ctx, c, session);
    requireThat(
      !session.outcome && session.merge?.state === 'running',
      'invalid_state',
      'No merge is active',
    );
    if (session.merge.cancel_requested) return session;
    const next = ctx.store.update(
      'sessions',
      { ...session, merge: { ...session.merge, cancel_requested: true } },
      session.revision,
    );
    ctx.store.event('session.merge_cancel_requested', next, next.project_id, {}, c.command_id);
    return next;
  },
  'session.setConnectors': (ctx, p, c) => {
    requireThat(p.role === 'user', 'permission_denied', 'Only user can change session connectors');
    const input = inputSchemas['session.setConnectors'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    requireThat(
      session.workspace_id && !session.outcome,
      'invalid_state',
      'Only an unfinished workspace session can change connectors',
    );
    revision(ctx, c, session);
    const next = ctx.store.update(
      'sessions',
      { ...session, enabled_user_connectors: input.enabled },
      session.revision,
    );
    ctx.store.event(
      'session.connectors_changed',
      next,
      next.project_id,
      { enabled: input.enabled },
      c.command_id,
    );
    const committed = afterCommit(ctx);
    const completion = Promise.resolve()
      .then(() => {
        if (committed()) releaseIdleConversation(ctx, session);
      })
      .finally(() => ctx.completions.delete(completion));
    ctx.completions.add(completion);
    return next;
  },
  'session.setPermissionMode': (ctx, p, c) => {
    requireThat(p.role === 'user', 'permission_denied', 'Only user can change the permission mode');
    const cause = c.command_id,
      input = inputSchemas['session.setPermissionMode'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    requireThat(
      !session.outcome,
      'invalid_state',
      'Only an unfinished session has a permission mode',
    );
    // A session without a workspace runs read-only, which only asking and planning keep.
    requireThat(
      session.workspace_id || READ_ONLY_MODES.includes(input.permission_mode),
      'unsupported_capability',
      'A read-only session only asks or plans',
    );
    revision(ctx, c, session);
    checkPermissionMode(session.runtime, input.permission_mode, p);
    const adapter = sessionAdapter(ctx, session),
      handle = [...ctx.handles.values()].find((h) => h.platform_session_id === session.id);
    requireThat(
      adapter?.setPermissionMode || !nativeTurnBusy(ctx, session),
      'unsupported_capability',
      'Runtime cannot change the permission mode during a turn',
    );
    const next = ctx.store.update(
      'sessions',
      { ...session, permission_mode: input.permission_mode },
      session.revision,
    );
    ctx.store.event(
      'session.permission_mode_changed',
      next,
      next.project_id,
      { permission_mode: input.permission_mode },
      cause,
    );
    // Without a live handle, the next native session starts in the stored mode.
    if (!handle) return next;
    const committed = afterCommit(ctx);
    const previous = session.permission_mode ?? 'ask';
    const completion = Promise.resolve()
      .then(() => {
        if (!committed()) return;
        // An idle process without a setter closes, and the next input resumes it in the new mode.
        if (!adapter?.setPermissionMode) return releaseIdleConversation(ctx, session);
        return applyPermissionMode(ctx, adapter, handle, previous, input.permission_mode, cause);
      })
      .finally(() => ctx.completions.delete(completion));
    ctx.completions.add(completion);
    return next;
  },
  'session.setUltracode': (ctx, p, c) => {
    requireThat(
      p.role === 'user' && !p.session_id,
      'unsupported_capability',
      'Only user can turn on ultracode',
    );
    const input = inputSchemas['session.setUltracode'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    requireThat(
      session.workspace_id && !session.outcome,
      'invalid_state',
      'Only an unfinished worktree session can change ultracode',
    );
    revision(ctx, c, session);
    requireThat(
      !input.ultracode || ultracodeSession(session),
      'unsupported_capability',
      'Ultracode runs only in a Claude session outside a board task',
    );
    const adapter = sessionAdapter(ctx, session),
      handle = [...ctx.handles.values()].find(
        (handle) => handle.platform_session_id === session.id,
      );
    requireThat(
      adapter?.setUltracode || !nativeTurnBusy(ctx, session),
      'unsupported_capability',
      'Runtime cannot change ultracode during a turn',
    );
    const next = ctx.store.update(
      'sessions',
      { ...session, ultracode: input.ultracode ? (true as const) : undefined },
      session.revision,
    );
    ctx.store.event(
      'session.ultracode_changed',
      next,
      next.project_id,
      { ultracode: input.ultracode },
      c.command_id,
    );
    if (!handle) return next;
    const committed = afterCommit(ctx);
    const completion = Promise.resolve()
      .then(() => {
        if (!committed()) return;
        if (!adapter?.setUltracode) return releaseIdleConversation(ctx, session);
        return applyUltracode(
          ctx,
          adapter,
          handle,
          session.ultracode === true,
          input.ultracode,
          c.command_id,
        );
      })
      .finally(() => ctx.completions.delete(completion));
    ctx.completions.add(completion);
    return next;
  },
  'session.setFastMode': (ctx, p, c) => {
    requireThat(
      p.role === 'user' && !p.session_id,
      'unsupported_capability',
      'Only user can select fast mode',
    );
    const input = inputSchemas['session.setFastMode'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    requireThat(
      session.workspace_id && !session.outcome,
      'invalid_state',
      'Only an unfinished worktree session can change fast mode',
    );
    revision(ctx, c, session);
    requireThat(
      !input.fast || sessionModel(ctx, session)?.fast,
      'unsupported_capability',
      'Model has no fast mode',
    );
    const adapter = sessionAdapter(ctx, session),
      handle = [...ctx.handles.values()].find(
        (handle) => handle.platform_session_id === session.id,
      );
    requireThat(
      adapter?.setFastMode || !nativeTurnBusy(ctx, session),
      'unsupported_capability',
      'Runtime cannot change fast mode during a turn',
    );
    const next = ctx.store.update(
      'sessions',
      { ...session, fast: input.fast ? (true as const) : undefined },
      session.revision,
    );
    ctx.store.event(
      'session.fast_mode_changed',
      next,
      next.project_id,
      { fast: input.fast },
      c.command_id,
    );
    if (!handle) return next;
    const committed = afterCommit(ctx);
    const completion = Promise.resolve()
      .then(() => {
        if (!committed()) return;
        if (!adapter?.setFastMode) return releaseIdleConversation(ctx, session);
        return applyFastMode(ctx, adapter, handle, session.fast === true, input.fast, c.command_id);
      })
      .finally(() => ctx.completions.delete(completion));
    ctx.completions.add(completion);
    return next;
  },
  'session.setModel': (ctx, p, c) => {
    requireThat(p.role === 'user', 'permission_denied', 'Only user can change the model');
    const cause = c.command_id,
      input = inputSchemas['session.setModel'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    requireThat(
      session.workspace_id && !session.outcome,
      'invalid_state',
      'Only an unfinished worktree session can change its model',
    );
    revision(ctx, c, session);
    requireThat(
      sessionAdapter(ctx, session)?.setModel || !nativeTurnBusy(ctx, session),
      'unsupported_capability',
      'Runtime cannot change the model during a turn',
    );
    return changeModel(ctx, session, input.model, input.effort, cause);
  },
  'session.setBackend': (ctx, p, c) => {
    requireThat(p.role === 'user', 'permission_denied', 'Only user can change the backend');
    const cause = c.command_id,
      input = inputSchemas['session.setBackend'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    requireThat(
      session.workspace_id && !session.outcome,
      'invalid_state',
      'Only an unfinished worktree session can change its backend',
    );
    // Another backend would carry the user's native session to another provider.
    refuseInPlace(ctx, session, 'A session in the user folder cannot change its backend');
    revision(ctx, c, session);
    requireThat(!nativeTurnBusy(ctx, session), 'invalid_state', 'Change the backend between turns');
    if (input.backend !== null) {
      requireThat(
        !onDevice(session),
        'invalid_input',
        `A session on device ${session.device_id} cannot use a backend, whose key would reach the device command line`,
      );
      backendProfile(ctx, session.runtime, input.backend);
    }
    const { backend_id: _previous, ...rest } = session;
    const next = ctx.store.update(
      'sessions',
      {
        ...rest,
        ...(input.backend !== null ? { backend_id: input.backend } : {}),
        ...(input.model !== undefined
          ? {
              requested_model: input.model,
              reported_model: undefined,
              fast:
                session.fast &&
                sessionModel(ctx, { ...session, requested_model: input.model })?.fast
                  ? (true as const)
                  : undefined,
            }
          : {}),
        ...(input.effort !== undefined ? { requested_effort: input.effort } : {}),
      },
      session.revision,
    );
    ctx.store.event(
      'session.backend_changed',
      next,
      next.project_id,
      {
        backend: input.backend,
        model: input.model ?? null,
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
      },
      cause,
    );
    // The backend is fixed for a native process; the next input resumes it on the new one.
    if (![...ctx.handles.values()].some((h) => h.platform_session_id === session.id)) return next;
    const committed = afterCommit(ctx);
    const completion = Promise.resolve()
      .then(() => {
        if (committed()) releaseIdleConversation(ctx, session);
      })
      .finally(() => ctx.completions.delete(completion));
    ctx.completions.add(completion);
    return next;
  },
};

/** Stores the session's model and effort, and applies them to its live native session once the command commits. */
function changeModel(
  ctx: ControlContext,
  session: Session,
  model: string,
  effort: EffortLevel | undefined,
  cause: string,
): Session {
  const adapter = sessionAdapter(ctx, session),
    handle = [...ctx.handles.values()].find((h) => h.platform_session_id === session.id);
  // Dropping the reported model lists the chosen one until the runtime reports again.
  const next = ctx.store.update(
    'sessions',
    {
      ...session,
      requested_model: model,
      requested_effort: effort,
      reported_model: undefined,
      fast:
        session.fast && sessionModel(ctx, { ...session, requested_model: model })?.fast
          ? (true as const)
          : undefined,
    },
    session.revision,
  );
  ctx.store.event(
    'session.model_changed',
    next,
    next.project_id,
    { model, effort: effort ?? null },
    cause,
  );
  // Without a live handle, the next native session starts with the stored model.
  if (!handle) return next;
  const committed = afterCommit(ctx);
  const previous = {
    model: session.requested_model,
    effort: session.requested_effort,
    fast: session.fast,
  };
  const completion = Promise.resolve()
    .then(() => {
      if (!committed()) return;
      // An idle process without a setter closes, and the next input resumes it with the new model.
      if (!adapter?.setModel) return releaseIdleConversation(ctx, session);
      return applyModel(
        ctx,
        adapter,
        handle,
        previous,
        model,
        effort,
        cause,
        session.fast !== next.fast ? next.fast === true : undefined,
      );
    })
    .finally(() => ctx.completions.delete(completion));
  ctx.completions.add(completion);
  return next;
}

type PermissionMode = NonNullable<SessionSpec['permission_mode']>;

const READ_ONLY_MODES: readonly PermissionMode[] = ['ask', 'plan'];

/** Sets the live native mode; a refusal restores the stored mode it replaced. */
export async function applyPermissionMode(
  ctx: ControlContext,
  adapter: HarnessAdapter,
  handle: SessionHandle,
  previous: PermissionMode,
  mode: PermissionMode,
  cause?: string,
): Promise<void> {
  let error: string | undefined;
  try {
    const receipt = await adapter.setPermissionMode!(handle, mode);
    if (!receipt.ok) error = receipt.reason ?? 'Runtime refused the permission mode';
  } catch (thrown) {
    error = String(thrown);
  }
  if (error === undefined) return;
  ctx.store.transaction(() => {
    // A session deleted meanwhile has no mode left to restore.
    const current = ctx.store.get<Session>('sessions', handle.platform_session_id);
    if (!current) return;
    ctx.store.event(
      'session.permission_mode_failed',
      current,
      current.project_id,
      { error },
      cause,
    );
    if ((current.permission_mode ?? 'ask') !== mode) return;
    const restored = ctx.store.update(
      'sessions',
      { ...current, permission_mode: previous },
      current.revision,
    );
    ctx.store.event(
      'session.permission_mode_changed',
      restored,
      restored.project_id,
      { permission_mode: previous },
      cause,
    );
  });
  ctx.changed();
}

export async function applyFastMode(
  ctx: ControlContext,
  adapter: HarnessAdapter,
  handle: SessionHandle,
  previous: boolean,
  fast: boolean,
  cause?: string,
): Promise<void> {
  let error: string | undefined;
  try {
    const receipt = await adapter.setFastMode!(handle, fast);
    if (!receipt.ok) error = receipt.reason ?? 'Runtime refused fast mode';
  } catch (thrown) {
    error = String(thrown);
  }
  if (error === undefined) return;
  ctx.store.transaction(() => {
    const current = ctx.store.get<Session>('sessions', handle.platform_session_id);
    if (!current) return;
    ctx.store.event('session.fast_mode_failed', current, current.project_id, { error }, cause);
    if ((current.fast === true) !== fast) return;
    const restored = ctx.store.update(
      'sessions',
      { ...current, fast: previous ? (true as const) : undefined },
      current.revision,
    );
    ctx.store.event(
      'session.fast_mode_changed',
      restored,
      restored.project_id,
      { fast: previous },
      cause,
    );
  });
  ctx.changed();
}

export async function applyUltracode(
  ctx: ControlContext,
  adapter: HarnessAdapter,
  handle: SessionHandle,
  previous: boolean,
  ultracode: boolean,
  cause?: string,
): Promise<void> {
  let error: string | undefined;
  try {
    const receipt = await adapter.setUltracode!(handle, ultracode);
    if (!receipt.ok) error = receipt.reason ?? 'Runtime refused ultracode';
  } catch (thrown) {
    error = String(thrown);
  }
  if (error === undefined) return;
  ctx.store.transaction(() => {
    const current = ctx.store.get<Session>('sessions', handle.platform_session_id);
    if (!current) return;
    ctx.store.event('session.ultracode_failed', current, current.project_id, { error }, cause);
    if ((current.ultracode === true) !== ultracode) return;
    const restored = ctx.store.update(
      'sessions',
      { ...current, ultracode: previous ? (true as const) : undefined },
      current.revision,
    );
    ctx.store.event(
      'session.ultracode_changed',
      restored,
      restored.project_id,
      { ultracode: previous },
      cause,
    );
  });
  ctx.changed();
}

/** Sets the live native model; a refusal restores the stored model and effort it replaced. */
export async function applyModel(
  ctx: ControlContext,
  adapter: HarnessAdapter,
  handle: SessionHandle,
  previous: { model?: string; effort?: EffortLevel; fast?: true },
  model: string,
  effort: EffortLevel | undefined,
  cause?: string,
  fast?: boolean,
): Promise<void> {
  let error: string | undefined;
  try {
    const receipt =
      fast === undefined
        ? await adapter.setModel!(handle, model, effort)
        : await adapter.setModel!(handle, model, effort, fast);
    if (!receipt.ok) error = receipt.reason ?? 'Runtime refused the model';
  } catch (thrown) {
    error = String(thrown);
  }
  if (error === undefined) return;
  ctx.store.transaction(() => {
    // A session deleted meanwhile has no model left to restore.
    const current = ctx.store.get<Session>('sessions', handle.platform_session_id);
    if (!current) return;
    ctx.store.event('session.model_failed', current, current.project_id, { error }, cause);
    if (current.requested_model !== model || current.requested_effort !== effort) return;
    const restored = ctx.store.update(
      'sessions',
      {
        ...current,
        requested_model: previous.model,
        requested_effort: previous.effort,
        fast: previous.fast,
      },
      current.revision,
    );
    ctx.store.event(
      'session.model_changed',
      restored,
      restored.project_id,
      { model: previous.model ?? null, effort: previous.effort ?? null },
      cause,
    );
  });
  ctx.changed();
}
