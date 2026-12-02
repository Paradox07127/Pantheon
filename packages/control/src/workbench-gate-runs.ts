import {
  requireThat,
  type Event,
  type Principal,
  type Project,
  type Landing,
  type LandingItem,
  type Session,
  type Workspace,
} from '@pantheon/domain';
import type {
  ProjectGateRun,
  ProjectGatesHistory,
  SessionGateRun,
  SessionGateRunResult,
  SessionGates,
  SessionGatesHistory,
} from '@pantheon/protocol';
import { projectAccess, type ControlContext } from './context.js';
import { gateCommands, gateFailed } from './landing.js';
import { gateOperationActive, runningGates } from './workbench-session-common.js';

/** Called after process reconciliation on startup; an explicit check is never silently rerun. */
export function recoverGateRuns(ctx: ControlContext): void {
  for (const session of ctx.store.list<Session>('sessions')) {
    if (!gateOperationActive(session)) continue;
    const cancelled = session.gate_run!.state === 'cancelling';
    const next = ctx.store.update(
      'sessions',
      {
        ...session,
        gate_run: {
          ...session.gate_run!,
          state: cancelled ? ('cancelled' as const) : ('failed' as const),
          finished_at: ctx.store.now(),
          ...(cancelled ? {} : { error: 'daemon_restart' }),
        },
      },
      session.revision,
    );
    ctx.store.event(
      cancelled ? 'session.gate_run_cancelled' : 'session.gate_run_failed',
      next,
      next.project_id,
      { run_id: session.gate_run!.id, ...(cancelled ? {} : { error: 'daemon_restart' }) },
    );
  }
}

export function finishGateRun(
  ctx: ControlContext,
  sessionId: string,
  runId: string,
  error?: unknown,
): void {
  ctx.store.transaction(() => {
    const session = ctx.store.get<Session>('sessions', sessionId);
    if (!session || session.gate_run?.id !== runId || !gateOperationActive(session)) return;
    const cancelled = session.gate_run.state === 'cancelling';
    // Shutdown leaves the intent for startup to settle after reaping recorded processes.
    if (ctx.closing && !cancelled) return;
    const next = ctx.store.update(
      'sessions',
      {
        ...session,
        gate_run: {
          ...session.gate_run,
          state: cancelled
            ? ('cancelled' as const)
            : error
              ? ('failed' as const)
              : ('completed' as const),
          finished_at: ctx.store.now(),
          ...(error && !cancelled ? { error: String(error) } : {}),
        },
      },
      session.revision,
    );
    ctx.store.event(
      cancelled
        ? 'session.gate_run_cancelled'
        : error
          ? 'session.gate_run_failed'
          : 'session.gate_run_completed',
      next,
      next.project_id,
      { run_id: runId, ...(error && !cancelled ? { error: String(error) } : {}) },
    );
  });
}

/** The newest gate result recorded for the session, by its merge or by session.gates.run. */
export function sessionGates(ctx: ControlContext, p: Principal, sessionId: string): SessionGates {
  const session = ctx.store.must<Session>('sessions', sessionId);
  projectAccess(ctx, p, session.project_id, 'project.read');
  requireThat(session.workspace_id, 'invalid_state', 'Session has no worktree');
  const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id),
    commands = gateCommands(
      ctx,
      ctx.store.must<Project>('projects', session.project_id),
      workspace,
      session,
    );
  const checked = ctx.store
    .kindEvents(session.project_id, ['session.gate_checked'])
    .findLast((event) => event.aggregate_id === session.id);
  const payload = checked?.payload as
    { commit: string; results: NonNullable<LandingItem['gate_results']> } | undefined;
  return {
    configured: !!commands?.length,
    ...(commands?.length ? { commands: commands.map((command) => command.name) } : {}),
    running: gateOperationActive(session) || runningGates(ctx).has(session.id),
    ...(session.gate_run
      ? {
          operation: {
            id: session.gate_run.id,
            state: session.gate_run.state,
            ...(session.gate_run.error ? { error: session.gate_run.error } : {}),
          },
        }
      : {}),
    last:
      checked && payload
        ? {
            commit: payload.commit,
            checked_at: checked.created_at,
            results: payload.results.map((result) => ({
              name: result.name,
              exit_code: result.exit_code,
              timed_out: result.timed_out,
              output_tail: result.output,
              ...(result.state ? { state: result.state } : {}),
              ...(result.reason ? { reason: result.reason } : {}),
              ...(result.tests ? { tests: result.tests } : {}),
              ...(result.carried ? { carried: true } : {}),
            })),
          }
        : null,
  };
}

/** The gate_started event of each gate_checked event, by its id: the session's last start after its previous check. */
function gateStarts(events: Event[]): Map<string, Event> {
  const starts = new Map<string, Event>(),
    open = new Map<string, Event>();
  for (const event of events)
    if (event.kind === 'session.gate_started') open.set(event.aggregate_id, event);
    else {
      const started = open.get(event.aggregate_id);
      if (started) starts.set(event.event_id, started);
      open.delete(event.aggregate_id);
    }
  return starts;
}

function gateStartedAt(checked: Event, started: Event | undefined): number {
  const recorded =
    (checked.payload as { results?: NonNullable<LandingItem['gate_results']> } | undefined)
      ?.results ?? [];
  return (
    started?.created_at ??
    checked.created_at - recorded.reduce((sum, r) => sum + (r.duration_ms ?? 0), 0)
  );
}

function gateRunResult(r: NonNullable<LandingItem['gate_results']>[number]): SessionGateRunResult {
  return {
    name: r.name,
    command: r.argv,
    ...(r.state ? { state: r.state } : {}),
    ...(r.state === 'skipped' ? { skipped: true } : {}),
    ...(r.reason ? { reason: r.reason } : {}),
    exit_code: r.exit_code,
    timed_out: r.timed_out,
    duration_ms: r.duration_ms,
    ...(r.tests ? { tests: r.tests } : {}),
    ...(r.carried ? { carried: true } : {}),
  };
}

function gateRun(
  checked: Event,
  started: Event | undefined,
  configured: NonNullable<Project['gates']>[string],
): SessionGateRun {
  const payload = (checked.payload ?? {}) as {
    commit?: string;
    results?: NonNullable<LandingItem['gate_results']>;
  };
  const recorded = payload.results ?? [];
  const started_at = new Date(gateStartedAt(checked, started)).toISOString();
  const finished_at = new Date(checked.created_at).toISOString();
  // A null exit code is a command that changed the candidate or was stopped: it failed too.
  const failed = recorded.some(gateFailed);
  // Runs recorded before gate_started carried the commands fall back to the current configuration.
  const commands =
    (started?.payload as { commands?: typeof configured } | undefined)?.commands ?? configured;
  const skipped: SessionGateRunResult[] = failed
    ? commands.slice(recorded.length).map((cmd) => ({
        name: cmd.name,
        command: cmd.argv,
        skipped: true,
      }))
    : [];
  const results: SessionGateRunResult[] = [...recorded.map(gateRunResult), ...skipped];
  return {
    run_id: checked.event_id,
    commit: payload.commit ?? '',
    started_at,
    finished_at,
    results,
  };
}

/** Recorded gate runs of the session, newest first. */
export function sessionGatesHistory(
  ctx: ControlContext,
  p: Principal,
  sessionId: string,
  limit = 20,
): SessionGatesHistory {
  const session = ctx.store.must<Session>('sessions', sessionId);
  projectAccess(ctx, p, session.project_id, 'project.read');
  requireThat(session.workspace_id, 'invalid_state', 'Session has no worktree');
  const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id),
    configured =
      gateCommands(
        ctx,
        ctx.store.must<Project>('projects', session.project_id),
        workspace,
        session,
      ) ?? [];
  const events = ctx.store
    .kindEvents(session.project_id, ['session.gate_checked', 'session.gate_started'])
    .filter((event) => event.aggregate_id === session.id);
  const starts = gateStarts(events);
  const runs = events
    .filter((event) => event.kind === 'session.gate_checked')
    .reverse()
    .slice(0, limit)
    .map((checked) => gateRun(checked, starts.get(checked.event_id), configured));
  return { runs };
}

/**
 * Recorded gate runs across the project's worktree sessions and branch landings whose gate reached
 * a verdict, newest finish first; with since, newest start first.
 */
export function projectGatesHistory(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
  limit = 30,
  since?: number,
): ProjectGatesHistory {
  projectAccess(ctx, p, projectId, 'project.read');
  requireThat(
    since !== undefined || limit <= 100,
    'invalid_input',
    'A limit above 100 requires since',
  );
  const project = ctx.store.must<Project>('projects', projectId);
  const sessions = new Map(
    ctx.store
      .list<Session>('sessions')
      .filter((session) => session.project_id === projectId && session.workspace_id)
      .map((session) => [session.id, session]),
  );
  const events = ctx.store.kindEvents(projectId, ['session.gate_checked', 'session.gate_started']);
  const starts = gateStarts(events);
  // Each session's earliest check, over all its recorded runs; events come oldest first.
  const firsts = new Map<string, string>();
  for (const event of events)
    if (event.kind === 'session.gate_checked' && !firsts.has(event.aggregate_id))
      firsts.set(event.aggregate_id, event.event_id);
  const sessionRuns = events
    .filter((event) => event.kind === 'session.gate_checked' && sessions.has(event.aggregate_id))
    .reverse()
    .map((checked) => {
      const started = starts.get(checked.event_id);
      return {
        at: gateStartedAt(checked, started),
        end: checked.created_at,
        run: (): ProjectGateRun => {
          const session = sessions.get(checked.aggregate_id)!,
            workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id!),
            configured = gateCommands(ctx, project, workspace, session) ?? [];
          return {
            ...gateRun(checked, started, configured),
            session_id: session.id,
            session_title: session.title ?? '',
            ...(firsts.get(session.id) === checked.event_id ? { first: true as const } : {}),
          };
        },
      };
    });
  // A landing keeps only the results of its last gate run, without the commands it did not reach;
  // one that ended before its gate's verdict keeps the steps that ran, so it is left out.
  const landingRuns = ctx.store
    .list<Landing>('landings')
    .filter(
      (landing) =>
        landing.project_id === projectId &&
        landing.finished_at !== undefined &&
        landing.gate_finished_at !== undefined &&
        !!landing.gate_results?.length,
    )
    .map((landing) => {
      const results = landing.gate_results!,
        end = landing.gate_finished_at!,
        at = landing.gate_started_at!;
      return {
        at,
        end,
        run: (): ProjectGateRun => ({
          run_id: landing.id,
          commit: landing.to_sha ?? '',
          started_at: new Date(at).toISOString(),
          finished_at: new Date(end).toISOString(),
          results: results.map(gateRunResult),
          landing_id: landing.id,
          branch: landing.branch,
          first: true,
        }),
      };
    });
  const newest = [...sessionRuns, ...landingRuns].sort((a, b) => b.end - a.end);
  const shown =
    since === undefined
      ? newest.slice(0, limit)
      : newest
          .filter((run) => run.at >= since)
          .sort((a, b) => b.at - a.at)
          .slice(0, limit);
  return { runs: shown.map(({ run }) => run()) };
}
