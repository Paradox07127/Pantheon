import { folderWork } from './folder-changes.js';
import { TURN_ENDS } from './lifecycle-events.js';
import path from 'node:path';
import {
  requireThat,
  type Approval,
  type Principal,
  type Project,
  type RuntimeModel,
  type LandingItem,
  type Session,
  type Workspace,
} from '@pantheon/domain';
import type { WorkbenchSession } from '@pantheon/protocol';
import { usesPantheonTools, type ControlContext } from './context.js';
import { gateFailed, type LandingOwner } from './landing.js';
import { stopTurn, unsnooze } from './session.js';

/** Uploads sit beside the artifacts directory, in the daemon's data directory. */
export function attachmentsDirectory(ctx: ControlContext, projectId: string): string {
  return path.join(ctx.dataDirectory, 'attachments', projectId);
}

/** The waits that make a listed session waiting, by run wait reason. */
export const WAITING_KIND: Partial<Record<string, WorkbenchSession['waiting_kind']>> = {
  approval: 'approval',
  question: 'question',
  baseline_review: 'baseline_review',
};

export interface SessionActivity {
  /** Epoch milliseconds. */
  at: number;
  opened?: number;
  gate_counts?: {
    passed: number;
    failed: number;
    skipped: number;
    running: number;
    not_run?: number;
  };
  checked?: { at: number; failed: boolean; stale: boolean; spec: string; commit: string };
  /** A gate started and has not been checked, cancelled or ended with its merge since. */
  gating?: boolean;
}

/** Each session's newest activity and newest gate run, read from the project's events. */
export function sessionActivity(
  ctx: ControlContext,
  projectId: string,
  approvals: Approval[],
): Map<string, SessionActivity> {
  const sessionOf = new Map(
    (
      ctx.store
        .statement(
          "SELECT id, data->>'$.session_id' AS session_id FROM session_turns WHERE data->>'$.project_id'=?",
        )
        .all(projectId) as { id: string; session_id: string }[]
    ).map((turn) => [turn.id, turn.session_id]),
  );
  const activity = new Map<string, SessionActivity>();
  const touch = (sessionId: string, at: number) => {
    const entry = activity.get(sessionId) ?? { at };
    entry.at = Math.max(entry.at, at);
    activity.set(sessionId, entry);
    return entry;
  };
  for (const approval of approvals)
    if (approval.session_id) touch(approval.session_id, approval.created_at);
  const kinds = [
    'session.opened',
    'session.merged',
    'session.merge_blocked',
    'session.merge_cancelled',
    'session.merge_cancel_requested',
    'session.gate_run_requested',
    'session.gate_started',
    'session.gate_checked',
    'session.gate_step_checked',
    'session.gate_run_cancelled',
    'session.gate_run_failed',
    'session.discarded',
    'session.closed',
    'turn.running',
    ...TURN_ENDS,
  ];
  // Only the gate counts read a payload; the turn events' payloads stay unread.
  const payloadKinds = [
    'session.gate_started',
    'session.gate_run_requested',
    'session.gate_step_checked',
    'session.gate_checked',
  ];
  const rows = ctx.store
    .statement(
      `SELECT kind, aggregate_id, created_at, CASE WHEN kind IN (${payloadKinds.map(() => '?').join(',')}) THEN payload END AS payload FROM events INDEXED BY events_project_kind WHERE project_id=? AND kind IN (${kinds.map(() => '?').join(',')}) ORDER BY sequence`,
    )
    .all(...payloadKinds, projectId, ...kinds) as {
    kind: string;
    aggregate_id: string;
    created_at: number;
    payload: string | null;
  }[];
  for (const event of rows) {
    const turnSession = sessionOf.get(event.aggregate_id),
      entry = touch(turnSession ?? event.aggregate_id, event.created_at);
    if (event.kind === 'session.opened') entry.opened = event.created_at;
    if (event.kind === 'session.gate_started' || event.kind === 'session.gate_run_requested') {
      const payload = JSON.parse(event.payload!) as { commands?: unknown[] };
      entry.gating = true;
      entry.gate_counts = {
        passed: 0,
        failed: 0,
        skipped: 0,
        running: payload.commands?.length ?? 0,
      };
    } else if (
      event.kind === 'session.gate_run_cancelled' ||
      event.kind === 'session.gate_run_failed' ||
      event.kind === 'session.merge_cancelled' ||
      event.kind === 'session.merge_blocked'
    ) {
      entry.gating = false;
      if (entry.gate_counts) entry.gate_counts.running = 0;
    } else if (
      event.kind === 'session.gate_step_checked' ||
      event.kind === 'session.gate_checked'
    ) {
      const { results, check_spec_hash, commit, total } = JSON.parse(event.payload!) as {
        results: NonNullable<LandingItem['gate_results']>;
        check_spec_hash: string;
        commit: string;
        total?: number;
      };
      const before = entry.gate_counts;
      entry.gate_counts = {
        passed: results.filter((result) => result.state !== 'skipped' && !gateFailed(result))
          .length,
        failed: results.filter(gateFailed).length,
        skipped: results.filter((result) => result.state === 'skipped').length,
        running: event.kind === 'session.gate_checked' ? 0 : total! - results.length,
      };
      // The run's planned total is in the counts its start or last step left.
      const notRun = before
        ? before.passed +
          before.failed +
          before.skipped +
          before.running +
          (before.not_run ?? 0) -
          results.length
        : 0;
      if (event.kind === 'session.gate_checked' && notRun > 0) entry.gate_counts.not_run = notRun;
      if (event.kind === 'session.gate_step_checked') continue;
      entry.gating = false;
      entry.checked = {
        at: event.created_at,
        failed: results.some(gateFailed),
        stale: false,
        spec: check_spec_hash,
        commit,
      };
    } else if (turnSession && entry.checked && TURN_ENDS.includes(event.kind))
      // The run checked the head it started on; a turn ending since may have committed.
      entry.checked.stale = true;
  }
  return activity;
}

/** The commit the session's changes count from: the project folder's HEAD when a folder session opened. */
export const sessionBase = (session: Session, workspace: Workspace) =>
  workspace.kind === 'in_place' ? session.in_place?.base_sha : workspace.base_sha;

/** Whether a merge the user starts commits the session's uncommitted files first: a worktree session the user opened or a conductor. */
export const commitsOnMerge = (ctx: ControlContext, session: Session) =>
  !session.in_place && (!usesPantheonTools(ctx, session) || !!session.conductor);

/** Whether landing or merging commits the session's uncommitted files first. */
export const commitsOnLand = (ctx: ControlContext, session: Session) =>
  !!session.in_place || commitsOnMerge(ctx, session);

/** The merge as the session list shows it, without what only the daemon reads. */
export function publicMerge(merge: NonNullable<Session['merge']>) {
  const { landing: _landing, allow_out_of_scope: _allowed, ...shown } = merge;
  return shown;
}

export const nativeKeys = (ctx: ControlContext, sessionId: string) =>
  [...ctx.handles]
    .filter(([, handle]) => handle.platform_session_id === sessionId)
    .map(([key]) => key);

/** Closes the session's native processes; false when one did not confirm it stopped. */
export async function closeNativeProcesses(
  ctx: ControlContext,
  sessionId: string,
): Promise<boolean> {
  await Promise.all(
    nativeKeys(ctx, sessionId).map((key) => stopTurn(ctx, key, undefined, 'close')),
  );
  return !nativeKeys(ctx, sessionId).length;
}

export const NO_MERGE_GATE = 'A session in the user folder has no merge gate';

/** Refuses a session in the user's own folder, which has no worktree to check, merge, discard or move. */
export function refuseInPlace(ctx: ControlContext, session: Session, message: string): void {
  requireThat(
    !session.workspace_id ||
      ctx.store.must<Workspace>('workspaces', session.workspace_id).kind !== 'in_place',
    'invalid_state',
    message,
  );
}

/** Refuses a session adopted in the user's own folder; one the user opened there gates, lands and discards. */
export function refuseAdopted(ctx: ControlContext, session: Session, message: string): void {
  if (!session.in_place) refuseInPlace(ctx, session, message);
}

export function holdsFolder(
  ctx: ControlContext,
  session: Session,
  workspace: Workspace,
  firstRoot: string | undefined,
  active: boolean,
) {
  return (
    workspace.kind === 'in_place' &&
    workspace.source === firstRoot &&
    session.state !== 'closed' &&
    !session.outcome &&
    !session.archived_at &&
    (active || folderWork(ctx, session.id).paths.size > 0)
  );
}

export function folderWriter(ctx: ControlContext, project: Project) {
  const active = ctx.store
    .statement(
      `
    SELECT data->>'$.session_id' AS id FROM session_turns WHERE data->>'$.project_id'=? AND data->>'$.state' IN ('queued','running')
    UNION SELECT data->>'$.session_id' FROM approvals WHERE data->>'$.project_id'=? AND data->>'$.state'='pending'
  `,
    )
    .all(project.id, project.id) as { id: string }[];
  const busy = new Set(active.map((row) => row.id));
  return ctx.store.list<Session>('sessions').find((session) => {
    if (session.project_id !== project.id || !session.workspace_id) return false;
    const workspace = ctx.store.get<Workspace>('workspaces', session.workspace_id);
    return (
      !!workspace && holdsFolder(ctx, session, workspace, project.roots[0], busy.has(session.id))
    );
  });
}
// Sessions whose session.gates.run is checking; its gate processes share the merge's key.
const gateRuns = new WeakMap<ControlContext, Set<string>>();

export function runningGates(ctx: ControlContext): Set<string> {
  let running = gateRuns.get(ctx);
  if (!running) gateRuns.set(ctx, (running = new Set()));
  return running;
}

export function gateOperationActive(session: Session): boolean {
  return session.gate_run?.state === 'running' || session.gate_run?.state === 'cancelling';
}

/** The session's landing owner; recovery reaps gate processes recorded under its key. */
export function sessionOwner(
  ctx: ControlContext,
  session: Session,
  gateRunId?: string,
): LandingOwner {
  return {
    key: `session-${session.id}`,
    session_id: session.id,
    projectId: session.project_id,
    cancelled: () => {
      const current = ctx.store.must<Session>('sessions', session.id);
      return (
        !!current.outcome ||
        !!current.stop_requested ||
        (gateRunId !== undefined
          ? current.gate_run?.id !== gateRunId || current.gate_run.state !== 'running'
          : !!current.merge?.cancel_requested)
      );
    },
    event: (kind, payload) => {
      const current = ctx.store.must<Session>('sessions', session.id);
      if (gateRunId && (current.gate_run?.id !== gateRunId || current.gate_run.state !== 'running'))
        return;
      ctx.store.event(
        `session.${kind}`,
        ctx.store.must<Session>('sessions', session.id),
        session.project_id,
        { ...payload, ...(gateRunId ? { run_id: gateRunId } : {}) },
      );
    },
  };
}

export const ultracodeSession = (session: { runtime: string }): boolean =>
  session.runtime === 'claude';

export function checkPermissionMode(
  runtime: string,
  mode: Session['permission_mode'],
  principal: Pick<Principal, 'role' | 'session_id'>,
): void {
  requireThat(
    (mode !== 'auto' || runtime === 'claude') &&
      (mode !== 'full_access' ||
        runtime === 'codex' ||
        runtime === 'claude' ||
        runtime === 'dsh') &&
      (!['auto', 'full_access'].includes(mode ?? '') ||
        (principal.role === 'user' && !principal.session_id)),
    'unsupported_capability',
    'Permission mode is unavailable for this runtime or principal',
  );
}

export function sessionModel(
  ctx: ControlContext,
  session: Pick<Session, 'project_id' | 'runtime' | 'requested_model' | 'reported_model'>,
): RuntimeModel | undefined {
  const models = ctx.runtimeModels.get(`${session.project_id}:${session.runtime}`);
  const model = session.requested_model ?? session.reported_model;
  return models?.find((row) => (model ? row.id === model || row.resolved === model : row.default));
}

export function archiveSession(ctx: ControlContext, sessionId: string, cause?: string): Session {
  const session = ctx.store.must<Session>('sessions', sessionId);
  if (session.archived_at) return session;
  unsnooze(ctx, session.id, 'archived', cause);
  const current = ctx.store.must<Session>('sessions', session.id);
  const next = ctx.store.update<Session>(
    'sessions',
    { ...current, archived_at: new Date(ctx.store.now()).toISOString() },
    current.revision,
  );
  ctx.store.event(
    'session.archived',
    next,
    next.project_id,
    { archived_at: next.archived_at },
    cause,
  );
  return next;
}

/** Reports whether the running command committed, once its transaction has ended. */
export function afterCommit(ctx: ControlContext): () => boolean {
  let rolledBack = false;
  ctx.rollback?.push(() => {
    rolledBack = true;
  });
  return () => !rolledBack;
}
