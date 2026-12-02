import { folderWork, reachableFolderRanges, observeFolder } from './folder-changes.js';
import { latestEvent } from './needs-you-item.js';
import {
  DomainError,
  hash,
  type Approval,
  type Principal,
  type Project,
  type ProjectBaseline,
  type Session,
  type SessionTurn,
  type Workspace,
} from '@pantheon/domain';
import type { WorkbenchSession } from '@pantheon/protocol';
import { projectAccess, type ControlContext } from './context.js';
import { gitWorkspace, restorableTurns } from './checkpoint.js';
import { checkedSource } from './source-git.js';
import { runGit } from './git.js';
import { gateCommands } from './landing.js';
import { runTimes, sessionRun } from './run-state.js';
import { sessionTasks } from './session-tasks.js';
import { workspaceReady } from './provisioning.js';
import {
  commitsOnLand,
  gateOperationActive,
  holdsFolder,
  publicMerge,
  runningGates,
  sessionActivity,
  type SessionActivity,
  sessionBase,
  sessionModel,
  ultracodeSession,
  WAITING_KIND,
} from './workbench-session-common.js';
import {
  HEAD_COMMIT,
  headOf,
  knownReads,
  prefetchedChanges,
  prefetchSlot,
  readsMoved,
  readStatus,
  sessionGitFacts,
  type SessionGitFacts,
  worktreeRead,
  type WorktreeRead,
  worktreeStatusArgs,
} from './workbench-worktree-reads.js';

/** The checked source of a folder session's uncommitted changes. */
function folderSource(
  ctx: ControlContext,
  p: Principal,
  workspace: Workspace,
): { directory: string; base: string } | undefined {
  try {
    // The scope check runs for every principal; only the Git read is reused.
    return { directory: checkedSource(ctx, p, workspace.project_id, workspace.path), base: 'HEAD' };
  } catch (error) {
    if (error instanceof DomainError) return undefined;
    throw error;
  }
}

/** When the baseline of a baseline session without a title started; the interface names it by this. */
export function baselineStart(
  ctx: ControlContext,
  session: Session,
): { baseline_started_at?: number } {
  if (session.title !== undefined || !session.baseline) return {};
  const baseline = ctx.store.must<ProjectBaseline>(
    'project_baselines',
    session.baseline.baseline_id,
  );
  return { baseline_started_at: baseline.created_at };
}

/** The listed state, with idle standing for ready too: telling them apart reads the worktree. */
export function listedState(
  ctx: ControlContext,
  session: Session,
  waiting: number,
  newestBaseline: string | undefined,
): WorkbenchSession['state'] {
  if (session.runtime_review)
    return session.state === 'running'
      ? 'running'
      : session.state === 'open'
        ? 'idle'
        : session.runtime_review.report
          ? 'done'
          : 'failed';
  if (!session.workspace_id) {
    const baseline = ctx.store.must<ProjectBaseline>(
      'project_baselines',
      session.baseline!.baseline_id,
    );
    return session.state === 'running'
      ? 'running'
      : waiting || (baseline.state === 'submitted' && baseline.id === newestBaseline)
        ? 'waiting'
        : baseline.state === 'running'
          ? 'idle'
          : baseline.state === 'failed'
            ? 'failed'
            : 'done';
  }
  const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id),
    // A folder session is never provisioned.
    provisioning = workspace.kind === 'in_place' ? 'ready' : workspace.provisioning?.state;
  return (
    session.outcome ??
    (session.merge?.state === 'running'
      ? 'merging'
      : provisioning === 'failed' || provisioning === 'cancelled' || session.state === 'closed'
        ? 'failed'
        : provisioning !== 'ready'
          ? 'starting'
          : waiting
            ? 'waiting'
            : session.state === 'running'
              ? 'running'
              : 'idle')
  );
}

export const newestBaselineId = (ctx: ControlContext, projectId: string) =>
  ctx.store
    .list<ProjectBaseline>('project_baselines')
    .filter((baseline) => baseline.project_id === projectId)
    .at(-1)?.id;

interface ListedSession {
  session: Session;
  requests: Approval[];
  state: WorkbenchSession['state'];
  activity: SessionActivity | undefined;
  workspace?: Workspace;
  commands?: ReturnType<typeof gateCommands>;
  /** The workspace's Git reads; absent when the list does not read the worktree. */
  cached?: WorktreeRead;
}

type ListedRead = ListedSession & { workspace: Workspace; cached: WorktreeRead };

/** The project's listed sessions with their state, and the cache entry of each the list reads Git for. */
function listedSessions(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
  readChanges: boolean,
  action = 'project.read',
): ListedSession[] {
  projectAccess(ctx, p, projectId, action);
  const approvals = ctx.store
    .list<Approval>('approvals')
    .filter((approval) => approval.project_id === projectId);
  const pending = approvals.filter(
    (approval) => approval.kind === 'permission' && approval.state === 'pending',
  );
  const newestBaseline = newestBaselineId(ctx, projectId);
  const activities = sessionActivity(ctx, projectId, approvals),
    project = ctx.store.must<Project>('projects', projectId);
  return ctx.store
    .list<Session>('sessions')
    .filter(
      (session) =>
        session.project_id === projectId &&
        (session.workspace_id || session.baseline || session.runtime_review),
    )
    .map((session) => {
      const requests = pending.filter((approval) => approval.session_id === session.id);
      const state = listedState(ctx, session, requests.length, newestBaseline),
        activity = activities.get(session.id);
      if (!session.workspace_id) return { session, requests, state, activity };
      const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id);
      return {
        session,
        requests,
        state,
        activity,
        workspace,
        // An adopted folder session has no merge gate.
        commands:
          workspace.kind === 'in_place' && !session.in_place
            ? undefined
            : gateCommands(ctx, project, workspace, session),
        ...(readChanges && workspaceReady(workspace) && workspace.removed_at === undefined
          ? { cached: worktreeRead(workspace.id, session.id, activity?.at ?? 0) }
          : {}),
      };
    });
}

type GitStep = { read: 'changes'; directory: string; base: string } | { read: 'facts' | 'head' };

interface ListedGit {
  changes: WorkbenchSession['changes'];
  worktree: { clean: boolean; head: string; unmerged: boolean } | null;
  head: string | undefined;
}

/** The worktree facts a listed session's state reads; null when its state reads none. */
function stateWorktree(
  session: Session,
  workspace: Workspace,
  state: WorkbenchSession['state'],
  facts: SessionGitFacts | null | undefined,
): ListedGit['worktree'] {
  // Ready means mergeable work, whatever files it changes.
  return (workspace.kind !== 'in_place' || sessionBase(session, workspace)) && state === 'idle'
    ? (facts ?? null)
    : null;
}

/** Commits on the base and nothing uncommitted, or uncommitted files the merge commits. */
const listsReady = (
  ctx: ControlContext,
  session: Session,
  workspace: Workspace,
  worktree: ListedGit['worktree'],
) =>
  !!worktree &&
  !worktree.unmerged &&
  (!session.in_place || folderWork(ctx, session.id).paths.size > 0) &&
  (worktree.clean
    ? worktree.head !== sessionBase(session, workspace)
    : commitsOnLand(ctx, session));

/** What the list shows of the worktree from the cached reads, or the next read the cache lacks. */
function listedGit(ctx: ControlContext, p: Principal, listed: ListedRead): ListedGit | GitStep {
  const { session, workspace, cached } = listed,
    base = sessionBase(session, workspace);
  const source = ['starting', 'failed', 'merged', 'discarded'].includes(listed.state)
    ? undefined
    : workspace.kind === 'in_place'
      ? folderSource(ctx, p, workspace)
      : { directory: workspace.path, base: base! };
  if ((workspace.kind !== 'in_place' || base) && cached.facts === undefined)
    return { read: 'facts' };
  if (source && cached.changes === undefined) return { read: 'changes', ...source };
  const changes = source ? cached.changes! : null;
  const worktree = stateWorktree(session, workspace, listed.state, cached.facts);
  // A commit or rollback outside a turn also moves HEAD off the commit the run checked.
  // Facts read before an empty commit would hide it, so a worktree without changed files reads HEAD too.
  const readsHead =
    !!listed.activity?.checked &&
    !!listed.commands?.length &&
    !!changes &&
    (!worktree || !changes.files);
  if (readsHead && cached.head === undefined) return { read: 'head' };
  return {
    changes,
    worktree,
    head: readsHead ? (cached.head ?? undefined) : worktree?.head,
  };
}

/** What the list shows of the worktree from the cached reads alone; a read not cached shows as unknown. */
function cachedListedGit(ctx: ControlContext, p: Principal, listed: ListedRead): ListedGit {
  const cached = { ...listed.cached, ...knownReads(listed.cached) };
  for (;;) {
    const next = listedGit(ctx, p, { ...listed, cached });
    if (!('read' in next)) return next;
    cached[next.read] = null;
  }
}

async function prefetchListedGit(
  ctx: ControlContext,
  p: Principal,
  listed: ListedRead,
  observed: Map<string, Promise<void>>,
) {
  const { workspace, cached } = listed;
  for (;;) {
    const next = listedGit(ctx, p, listed);
    if (!('read' in next)) return;
    if (next.read === 'changes') {
      let owned;
      if (listed.session.in_place?.base_sha) {
        if (!cached.facts) {
          cached.changes = null;
          continue;
        }
        const root = workspace.source!;
        if (!observed.has(root)) observed.set(root, observeFolder(ctx, listed.session, 'read'));
        await observed.get(root);
        const work = folderWork(ctx, listed.session.id);
        owned = {
          paths: cached.facts.clean ? [] : [...work.paths.keys()],
          ranges: await reachableFolderRanges(next.directory, work.ranges, cached.facts.head),
        };
      }
      ({ changes: cached.changes } = await prefetchedChanges(next.directory, next.base, owned));
    } else if (next.read === 'facts') {
      cached.facts = sessionGitFacts(
        // A read from before the session's last activity may not show what that activity did.
        await readStatus(workspace.path, await worktreeStatusArgs(), workspace.id, cached.activity),
        workspace.source_branch
          ? await runGit(
              workspace.path,
              [
                'rev-list',
                '--left-right',
                '--count',
                `HEAD...refs/heads/${workspace.source_branch}`,
                '--',
              ],
              undefined,
              true,
            )
          : undefined,
      );
    } else cached.head = headOf(await runGit(workspace.path, HEAD_COMMIT, undefined, true));
    cached.at = Date.now();
  }
}

/**
 * Runs the Git reads sessionList would run, asynchronously, into its cache; emits
 * workspace.repository_changed when a read this call started found what the list did not show.
 */
export function prefetchWorktreeReads(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
): Promise<void> {
  const observed = new Map<string, Promise<void>>();
  const started: WorktreeRead[] = [],
    awaited: Promise<void>[] = [];
  const reads = listedSessions(ctx, p, projectId, true)
    .filter((listed): listed is ListedRead => !!listed.cached)
    .map((listed) => {
      const { cached } = listed;
      if (!cached.prefetch) {
        started.push(cached);
        cached.reading = true;
        cached.prefetch = prefetchSlot(() => prefetchListedGit(ctx, p, listed, observed)).finally(
          () => delete cached.reading,
        );
      }
      if (!cached.aged) awaited.push(cached.prefetch);
      return cached.prefetch;
    });
  const work: Promise<void> = Promise.all(reads)
    .then(() => {
      if (ctx.closing || !started.some(readsMoved)) return;
      // Clients read the list again only after an event.
      ctx.store.event(
        'workspace.repository_changed',
        ctx.store.must<Project>('projects', projectId),
        projectId,
        {},
      );
      ctx.changed();
    })
    .finally(() => ctx.completions.delete(work));
  ctx.completions.add(work);
  // Reads that only aged out land later with their event; racing work keeps its failure handled.
  return Promise.race([work, Promise.all(awaited).then(() => undefined)]);
}

/** The listed session's gate without its counts; head is the worktree HEAD the list read, if any. */
function listedGate(
  ctx: ControlContext,
  { session, activity, commands }: ListedSession,
  head: string | undefined,
): Omit<NonNullable<WorkbenchSession['gate']>, 'passed' | 'failed' | 'running'> | undefined {
  const checked = activity?.checked;
  return !commands?.length
    ? undefined
    : session.gate_run?.state === 'cancelling' || session.gate_run?.state === 'cancelled'
      ? { state: session.gate_run.state }
      : session.gate_run?.state === 'failed'
        ? {
            state: 'failed',
            ...(session.gate_run.finished_at
              ? { finished_at: new Date(session.gate_run.finished_at).toISOString() }
              : {}),
          }
        : gateOperationActive(session) ||
            runningGates(ctx).has(session.id) ||
            (session.merge?.state === 'running' && activity?.gating)
          ? { state: 'running' }
          : checked
            ? {
                state:
                  checked.stale ||
                  checked.spec !== hash(commands) ||
                  (head !== undefined && head !== checked.commit)
                    ? 'stale'
                    : checked.failed
                      ? 'failed'
                      : 'passed',
                finished_at: new Date(checked.at).toISOString(),
              }
            : undefined;
}

/** The state, merge and gate of the project's listed sessions as sessionList(…, false) lists them. */
export function listedOutcomes(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
  action: string,
): (Pick<WorkbenchSession, 'id' | 'state' | 'merge'> & { gate: ReturnType<typeof listedGate> })[] {
  return listedSessions(ctx, p, projectId, false, action).map((each) => ({
    id: each.session.id,
    state: each.state,
    merge: each.workspace && each.session.merge ? publicMerge(each.session.merge) : null,
    gate: listedGate(ctx, each, undefined),
  }));
}

/** When the session's running send turn last started running; empty when none runs or no event says. */
function turnStartedAt(
  ctx: ControlContext,
  turns: readonly Pick<SessionTurn, 'id' | 'kind' | 'state'>[],
): { turn_started_at?: string } {
  const running = turns.findLast((turn) => turn.kind === 'send' && turn.state === 'running');
  const started = running && latestEvent(ctx, running.id, 'turn.running');
  return started ? { turn_started_at: new Date(started.created_at).toISOString() } : {};
}

/**
 * Runs no Git: true and 'cached' show the reads prefetchWorktreeReads cached, and a read not cached
 * yet as unknown; false skips the worktree reads, so ready sessions list as idle. action is the
 * method the access check names.
 */
export function sessionList(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
  readChanges: boolean | 'cached' = true,
  action = 'project.read',
): WorkbenchSession[] {
  const listed = listedSessions(ctx, p, projectId, readChanges !== false, action);
  const firstRoot = ctx.store.must<Project>('projects', projectId).roots[0];
  // Free text is read as JSON and parsed here: ->> would not keep a lone surrogate.
  type ListedTurn = Pick<SessionTurn, 'id' | 'session_id' | 'kind' | 'state'> & {
    delivery_reason: string | null;
    rolled_back: number | null;
    usage: string | null;
  };
  const latestSends = new Map<string, ListedTurn>(),
    // The usage JSON of each session's newest turn that reports context tokens.
    latestContexts = new Map<string, string>(),
    firstInputs = new Map<string, { text: string; at: string }>();
  const initialInputs = new Set<string>();
  const queued = ctx.store
    .statement(
      "SELECT e.created_at, t.data->>'$.session_id' AS session_id, t.data->>'$.origin' AS origin, t.data->'$.input' AS input FROM events e INDEXED BY events_project_kind JOIN session_turns t ON t.id=e.aggregate_id WHERE e.project_id=? AND e.kind='turn.queued' ORDER BY e.sequence",
    )
    .all(projectId) as {
    created_at: number;
    session_id: string;
    origin: SessionTurn['origin'] | null;
    input: string;
  }[];
  for (const turn of queued) {
    // Analysis marks both its generated first turn and user follow-ups as reflection.
    const generated =
      turn.origin && (turn.origin !== 'reflection' || !initialInputs.has(turn.session_id));
    initialInputs.add(turn.session_id);
    if (!generated && !firstInputs.has(turn.session_id))
      firstInputs.set(turn.session_id, {
        text: (JSON.parse(turn.input) as string).slice(0, 200),
        at: new Date(turn.created_at).toISOString(),
      });
  }
  const projectTurns = ctx.store
    .statement(
      "SELECT id, data->>'$.session_id' AS session_id, data->>'$.kind' AS kind, data->>'$.state' AS state, data->'$.delivery_reason' AS delivery_reason, data->>'$.rolled_back' AS rolled_back, CASE WHEN json_type(data,'$.usage.context_tokens') IS NOT NULL THEN data->'$.usage' END AS usage FROM session_turns WHERE data->>'$.project_id'=? ORDER BY rowid",
    )
    .all(projectId) as ListedTurn[];
  for (const turn of projectTurns) {
    if (turn.kind === 'send' && !turn.rolled_back) latestSends.set(turn.session_id, turn);
    if (turn.usage !== null) latestContexts.set(turn.session_id, turn.usage);
  }
  const sessionTurns = new Map<string, ListedTurn[]>();
  for (const turn of projectTurns)
    sessionTurns.set(turn.session_id, [...(sessionTurns.get(turn.session_id) ?? []), turn]);
  const times = runTimes(
      ctx,
      projectId,
      new Map(projectTurns.map((turn) => [turn.id, turn.session_id])),
    ),
    now = ctx.store.now();
  const compactions = new Map<string, number>();
  for (const event of ctx.store
    .statement(
      "SELECT aggregate_id FROM events INDEXED BY events_project_kind WHERE project_id=? AND kind='agent.context.compacted'",
    )
    .all(projectId) as { aggregate_id: string }[])
    compactions.set(event.aggregate_id, (compactions.get(event.aggregate_id) ?? 0) + 1);
  const latestErrors = new Map<string, string>(),
    latestErrorCodes = new Map<string, string>();
  // A payload field that is not a string reads as null.
  const text = (field: string, as: '->' | '->>') =>
    `CASE WHEN json_type(payload,'$.${field}')='text' THEN payload${as}'$.${field}' END AS ${field}`;
  for (const event of ctx.store
    .statement(
      `SELECT kind, aggregate_id, ${text('turn_id', '->>')}, ${text('error_code', '->')}, ${text('error', '->')} FROM events INDEXED BY events_project_kind WHERE project_id=? AND kind IN ('turn.failed','turn.cancelled','agent.turn.completed') ORDER BY sequence`,
    )
    .all(projectId) as {
    kind: string;
    aggregate_id: string;
    turn_id: string | null;
    error_code: string | null;
    error: string | null;
  }[]) {
    // The runtime's own code comes on its completion event, keyed by turn_id; a launch failure's on turn.failed.
    const turnId = event.kind === 'agent.turn.completed' ? event.turn_id : event.aggregate_id;
    if (turnId === null) continue;
    if (event.error_code !== null) latestErrorCodes.set(turnId, JSON.parse(event.error_code));
    if (event.kind !== 'agent.turn.completed' && event.error !== null)
      latestErrors.set(turnId, JSON.parse(event.error));
  }
  // Each spawned session's turns its main agent was told of, as session and turn id.
  const toldTurns = new Set(
    (
      ctx.store
        .statement(
          "SELECT aggregate_id, payload->>'$.turn_id' AS turn_id FROM events INDEXED BY events_project_kind WHERE project_id=? AND kind='session.spawner_notified'",
        )
        .all(projectId) as { aggregate_id: string; turn_id: string | null }[]
    ).map((event) => `${event.aggregate_id}\0${event.turn_id}`),
  );
  const restorable = restorableTurns(ctx, projectId);
  return listed.map((each): WorkbenchSession => {
    const { session, requests, state, activity, workspace, cached } = each;
    const latestTurn = latestSends.get(session.id);
    const turnError = (
      latestTurn &&
      (latestErrors.get(latestTurn.id) ??
        (latestTurn.delivery_reason === null
          ? undefined
          : (JSON.parse(latestTurn.delivery_reason) as string | null)))
    )?.slice(0, 200);
    const turnErrorCode =
      latestTurn && ['failed', 'cancelled'].includes(latestTurn.state)
        ? latestErrorCodes.get(latestTurn.id)
        : undefined;
    const waiting = requests.length;
    const request = [...requests].sort((a, b) => a.created_at - b.created_at)[0];
    const usageJson = latestContexts.get(session.id);
    const usage =
      usageJson === undefined
        ? undefined
        : (JSON.parse(usageJson) as NonNullable<SessionTurn['usage']>);
    const marks = {
      ...(session.pinned_at ? { pinned_at: session.pinned_at } : {}),
      ...(session.archived_at ? { archived_at: session.archived_at } : {}),
      ...(session.snoozed_at ? { snoozed_at: session.snoozed_at } : {}),
      ...(session.backend_id ? { backend_id: session.backend_id } : {}),
      ...(session.forked_from ? { forked_from: session.forked_from } : {}),
      ...(session.spawned_by ? { spawned_by: session.spawned_by } : {}),
      ...(session.conductor ? { conductor: true as const } : {}),
    };
    const goal = firstInputs.get(session.id);
    const fastModel = sessionModel(ctx, session)?.fast || session.fast;
    const facts = {
      ...(fastModel ? { fast_mode: { on: session.fast === true, ...session.fast_mode } } : {}),
      ...(ultracodeSession(session) ? { ultracode: session.ultracode === true } : {}),
      remote_pull: session.remote_pull ?? {
        status: 'not_needed' as const,
        changed_at: new Date(activity?.opened ?? 0).toISOString(),
      },
      ...(goal ? { goal } : {}),
      ...turnStartedAt(ctx, sessionTurns.get(session.id) ?? []),
      ...(session.device_id ? { device_id: session.device_id } : {}),
      compaction_count: compactions.get(session.id) ?? 0,
      ...(session.auto_compact_at_tokens !== undefined
        ? { auto_compact_at_tokens: session.auto_compact_at_tokens }
        : {}),
      ...(session.enabled_user_connectors !== undefined
        ? { enabled_user_connectors: session.enabled_user_connectors }
        : {}),
      ...(latestTurn
        ? {
            last_turn: {
              id: latestTurn.id,
              state: latestTurn.state,
              ...(turnError ? { error: turnError } : {}),
              ...(turnErrorCode ? { error_code: turnErrorCode } : {}),
              ...(session.spawned_by && toldTurns.has(`${session.id}\0${latestTurn.id}`)
                ? { told_main_agent: true as const }
                : {}),
            },
          }
        : {}),
      ...(request
        ? {
            waiting_request: {
              id: request.id,
              revision: request.revision,
              tool: request.tool ?? '',
              ...(request.input_summary ? { detail: request.input_summary } : {}),
            },
          }
        : {}),
      ...(usage?.context_window !== undefined
        ? { context: { used_tokens: usage.context_tokens!, window_tokens: usage.context_window } }
        : {}),
      ...(session.pull_request ? { pull_request: session.pull_request } : {}),
      // As session.rollback, which restores files only of an open session in a git worktree.
      ...(restorable.has(session.id) && !session.outcome && gitWorkspace(ctx, session)
        ? { checkpoint_turn_id: restorable.get(session.id) }
        : {}),
      workspace_kind: 'linked_worktree' as const,
      reconciling: session.state === 'reconciling',
      stopping: !!session.stop_pending || (!!session.stop_requested && !session.outcome),
      created_at: new Date(activity?.opened ?? 0).toISOString(),
      last_activity_at: new Date(activity?.at ?? 0).toISOString(),
    };
    const withRun = (shown: WorkbenchSession): WorkbenchSession => {
      const run = sessionRun(
          ctx,
          session,
          shown,
          sessionTurns.get(session.id) ?? [],
          requests,
          times.get(session.id) ?? {},
          now,
        ),
        waitingKind = shown.state === 'waiting' ? WAITING_KIND[run.wait?.reason ?? ''] : undefined,
        running =
          session.state === 'closed'
            ? 0
            : sessionTasks(ctx, session.id).tasks.filter((task) => task.state === 'running').length;
      return {
        ...shown,
        run,
        ...(running ? { tasks: { running } } : {}),
        ...(waitingKind ? { waiting_kind: waitingKind } : {}),
        ...(session.recap ? { recap: session.recap } : {}),
      };
    };
    if (!workspace)
      return withRun({
        id: session.id,
        ...(session.runtime_review ? { runtime_review: true } : {}),
        title: session.title ?? '',
        ...baselineStart(ctx, session),
        runtime: session.runtime,
        model: session.reported_model ?? session.requested_model ?? null,
        effort: session.requested_effort ?? null,
        permission_mode: session.permission_mode ?? 'ask',
        workspace_id: null,
        state,
        waiting,
        changes: null,
        merge: null,
        ...facts,
        ...marks,
      });
    const { changes, worktree, head } = !cached
      ? { changes: null, worktree: null, head: undefined }
      : cachedListedGit(ctx, p, { ...each, workspace, cached });
    const gitFacts = cached && knownReads(cached).facts;
    const gate = listedGate(ctx, each, head);
    return withRun({
      id: session.id,
      title: session.title ?? '',
      runtime: session.runtime,
      model: session.reported_model ?? session.requested_model ?? null,
      effort: session.requested_effort ?? null,
      permission_mode: session.permission_mode ?? 'ask',
      workspace_id: workspace.id,
      state: listsReady(ctx, session, workspace, worktree) ? 'ready' : state,
      waiting,
      changes,
      merge: session.merge ? publicMerge(session.merge) : null,
      ...facts,
      workspace_kind: workspace.kind,
      ...(session.in_place ? { lands: true as const } : {}),
      ...(holdsFolder(
        ctx,
        session,
        workspace,
        firstRoot,
        waiting > 0 ||
          !!sessionTurns
            .get(session.id)
            ?.some((t) => t.state === 'queued' || t.state === 'running'),
      )
        ? { holds_folder: true as const }
        : {}),
      ...(session.worktree_reason
        ? {
            worktree_reason: {
              holder_session_id: session.worktree_reason.holder_session_id,
              holder_title:
                ctx.store.get<Session>('sessions', session.worktree_reason.holder_session_id)
                  ?.title ?? '',
            },
          }
        : {}),
      ...(gitFacts
        ? { branch: gitFacts.branch, ahead: gitFacts.ahead, behind: gitFacts.behind }
        : {}),
      ...(gate
        ? {
            gate: {
              ...gate,
              ...(activity?.gate_counts ?? { passed: 0, failed: 0, skipped: 0, running: 0 }),
            },
          }
        : {}),
      ...marks,
    });
  });
}
