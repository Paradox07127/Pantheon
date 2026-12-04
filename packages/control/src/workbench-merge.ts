import {
  commitFolderWork,
  folderDirtyPaths,
  folderWork,
  reachableFolderRanges,
  observeFolder,
  sharedFolderPaths,
  type CommitRange,
} from './folder-changes.js';
import { listLandedCommits, recordSessionLanding } from './project-landings.js';
import { settleMilestones } from './milestone-gate.js';
import { workflowPolicy } from './workflow-policy.js';
import { onDevice } from './remote-workspace.js';
import {
  DomainError,
  hash,
  id,
  requireThat,
  type Principal,
  type Project,
  type LandingItem,
  type Session,
  type SessionTurn,
  type Workspace,
} from '@pantheon/domain';
import { inputSchemas, PROTOCOL_VERSION, type Command } from '@pantheon/protocol';
import { projectAccess, revision, type ControlContext, type Handler } from './context.js';
import { callerBot, directs, sessionBotRefusal, userOrBot } from './bots.js';
import { git, numstatFiles, PATCH_BOUND, TIME_BOUND, userGit } from './source-git.js';
import { nulList, runGit, type GitResult } from './git.js';
import {
  afterSourceLandings,
  agentConfiguration,
  botGateFiles,
  changedGateFiles,
  checkGates,
  droppedTests,
  gateArgv,
  gitOperationInProgress,
  gateCommands,
  gateFailed,
  landWorkspace,
  recordGateBaseline,
  sessionGateResults,
  type LandingOwner,
  type LandingProgress,
} from './landing.js';
import { workspaceReady } from './provisioning.js';
import { mergesPreparing, nativeTurnActive, unsnooze } from './session.js';
import { requireNoBlockingReview } from './review.js';
import { notifySession } from './session-wake.js';
import { readUserConfig } from './user-config.js';
import {
  afterCommit,
  archiveSession,
  closeNativeProcesses,
  commitsOnMerge,
  gateOperationActive,
  NO_MERGE_GATE,
  refuseAdopted,
  runningGates,
  sessionOwner,
} from './workbench-session-common.js';
import {
  branchStatus,
  forgetWorktreeReads,
  HEAD_COMMIT,
  headOf,
  readStatus,
  SOURCE_STATUS,
  worktreeStatusArgs,
} from './workbench-worktree-reads.js';
import { finishGateRun } from './workbench-gate-runs.js';

const merges = new WeakMap<ControlContext, Set<string>>();

/** Runs a queued merge off the dispatch loop; its job stays pending until a result commits. */
export function mergeSession(ctx: ControlContext, sessionId: string, jobId: string): void {
  let running = merges.get(ctx);
  if (!running) merges.set(ctx, (running = new Set()));
  if (ctx.closing || running.has(jobId)) return;
  const session = ctx.store.get<Session>('sessions', sessionId),
    workspace = session?.workspace_id
      ? ctx.store.get<Workspace>('workspaces', session.workspace_id)
      : undefined;
  if (!session || !workspace) {
    // A session or worktree retired or deleted with its merge still queued has nothing to merge.
    ctx.store.transaction(() => {
      if (session) recordSessionLanding(ctx, session, 'blocked', 'workspace_missing');
      ctx.store.event(
        'session.merge_dropped',
        session ?? { id: sessionId, revision: 0 },
        session?.project_id ?? '',
        { reason: session ? 'workspace_missing' : 'session_missing' },
      );
      ctx.store.mark(jobId, 'done');
    });
    return;
  }
  running.add(jobId);
  void afterSourceLandings(ctx, workspace.source ?? workspace.path, () =>
    completeMerge(ctx, sessionId, jobId).finally(() => running.delete(jobId)),
  );
}

/** Tells a conductor how the merge of its own work ended, or the conductor that spawned the session. */
function notifyMergeWatcher(
  ctx: ControlContext,
  session: Session,
  outcome: string,
  cause: string,
): void {
  const watcher = session.conductor ? session.id : session.spawned_by?.session_id;
  if (watcher)
    notifySession(
      ctx,
      watcher,
      `[${outcome.startsWith('landed ') ? 'landed' : 'blocked'}] [Pantheon] Session ${session.title ? `"${session.title}" ` : ''}(${session.id}) ${outcome}.`,
      cause,
    );
}

async function completeMerge(ctx: ControlContext, sessionId: string, jobId: string): Promise<void> {
  const session = ctx.store.must<Session>('sessions', sessionId);
  if (session.outcome || session.merge?.state !== 'running') {
    ctx.store.mark(jobId, 'done');
    return;
  }
  const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id!);
  const saved = session.merge.landing;
  let alreadyLanded = saved?.stage === 'fast_forwarded';
  if (session.merge.cancel_requested && saved?.stage === 'gated') {
    // A crash can happen after git moved the branch and before the receipt was saved.
    const landed = await runGit(
      workspace.source ?? workspace.path,
      ['merge-base', '--is-ancestor', saved.candidate, `refs/heads/${saved.branch}`],
      undefined,
      true,
    );
    if (landed.exit_code !== 0 && landed.exit_code !== 1) return;
    alreadyLanded = landed.exit_code === 0;
  }
  if (session.merge.cancel_requested && !alreadyLanded) {
    ctx.store.transaction(() => {
      const current = ctx.store.must<Session>('sessions', session.id);
      const next = ctx.store.update(
        'sessions',
        { ...current, merge: { state: 'blocked' as const, reason: 'cancelled' } },
        current.revision,
      );
      recordSessionLanding(ctx, next, 'blocked', 'cancelled');
      ctx.store.event('session.merge_cancelled', next, next.project_id, { reason: 'cancelled' });
      ctx.store.mark(jobId, 'done');
    });
    return;
  }
  const head = await runGit(
    workspace.path,
    ['rev-parse', '--verify', 'HEAD^{commit}'],
    undefined,
    true,
  );
  const headSha = head.exit_code === 0 ? head.stdout.toString().trim() : undefined;
  const gateNow = () =>
    gateCommands(
      ctx,
      ctx.store.must<Project>('projects', session.project_id),
      workspace,
      ctx.store.must<Session>('sessions', session.id),
    );
  const commands = gateNow(),
    owner: LandingOwner = sessionOwner(ctx, session);
  const saveProgress = (landing: LandingProgress) =>
    ctx.store.transaction(() => {
      const current = ctx.store.must<Session>('sessions', session.id);
      ctx.store.update(
        'sessions',
        { ...current, merge: { ...current.merge!, landing } },
        current.revision,
      );
    });
  // Once the source moved, a rerun only writes the receipt.
  const item: LandingItem | undefined =
    alreadyLanded && saved
      ? {
          workspace_id: workspace.id,
          source: workspace.source ?? workspace.path,
          state: 'landed',
          branch: saved.branch,
          from_sha: saved.from_sha,
          to_sha: saved.candidate,
        }
      : await landWorkspace(
          ctx,
          {
            ...owner,
            allowGateChange: session.merge.allow_gate_change,
            byBot: session.merge.bot_id !== undefined,
            allowedGateFiles: session.allowed_gate_files,
            // A gate changed meanwhile does not decide this merge; the session's next turn merges on it.
            cancelled: () => owner.cancelled() || gateArgv(gateNow()) !== gateArgv(commands),
            progress: { saved, save: saveProgress },
          },
          workspace,
          headSha,
          commands,
        );
  if (!item) return;
  if (ctx.store.must<Session>('sessions', session.id).outcome) {
    // A discard while the merge held the worktree could not remove it then.
    ctx.store.transaction(() => {
      ctx.store.enqueue('workspace.remove', { workspace_id: workspace.id, reason: 'discarded' });
      ctx.store.mark(jobId, 'done');
    });
    return;
  }
  if (item.state === 'landed') {
    if (saved?.stage !== 'fast_forwarded')
      saveProgress({
        stage: 'fast_forwarded',
        candidate: item.to_sha!,
        branch: item.branch!,
        from_sha: item.from_sha!,
      });
    ctx.failpoint('after_fast_forward_before_receipt');
    // The pending job lands again as a no-op and retries the close.
    if (!session.conductor && !(await closeNativeProcesses(ctx, session.id))) return;
    const changed = item.from_sha !== item.to_sha;
    const [numstat, commits] = await Promise.all([
      runGit(
        item.source,
        ['diff', '--numstat', '-z', item.from_sha!, item.to_sha!],
        undefined,
        true,
        { max_buffer: 4 * PATCH_BOUND, timeout_ms: TIME_BOUND },
      ),
      changed ? listLandedCommits(item.source, item.from_sha!, item.to_sha!) : [],
    ]);
    const files = numstat.exit_code === 0 ? numstatFiles(numstat.stdout) : [];
    ctx.store.transaction(() => {
      const current = ctx.store.must<Session>('sessions', session.id);
      // A conductor stays open in its worktree at the landed commit.
      const next = ctx.store.update(
        'sessions',
        current.conductor
          ? { ...current, merge: undefined, allowed_gate_files: undefined }
          : { ...current, state: 'closed' as const, outcome: 'merged' as const, merge: undefined },
        current.revision,
      );
      recordSessionLanding(
        ctx,
        next,
        changed ? 'landed' : 'no_changes',
        null,
        changed ? item.to_sha! : null,
        commits,
      );
      ctx.store.event('session.merged', next, next.project_id, {
        branch: item.branch,
        source: item.source,
        from_sha: item.from_sha,
        to_sha: item.to_sha,
        ...(headSha ? { head_sha: headSha } : {}),
        files: files.length,
        additions: files.reduce((sum, file) => sum + (file.additions ?? 0), 0),
        deletions: files.reduce((sum, file) => sum + (file.deletions ?? 0), 0),
      });
      settleMilestones(ctx, next.project_id);
      // A run resumed after a restart landed on the results its earlier run saved.
      recordGateBaseline(
        ctx,
        next,
        next.project_id,
        item.source,
        item.branch!,
        item.gate_results ?? sessionGateResults(ctx, next.project_id, next.id, item.to_sha!),
        commands,
      );
      if (current.conductor) {
        const landed = ctx.store.must<Workspace>('workspaces', workspace.id);
        ctx.store.update('workspaces', { ...landed, base_sha: item.to_sha! }, landed.revision);
      } else {
        unsnooze(ctx, session.id, 'session_ended');
        if (readUserConfig(ctx.userConfigDir).auto_archive_merged) archiveSession(ctx, session.id);
        ctx.store.enqueue('workspace.remove', { workspace_id: workspace.id, reason: 'merged' });
      }
      notifyMergeWatcher(ctx, next, `landed on ${item.branch} at ${item.to_sha}`, jobId);
      ctx.store.mark(jobId, 'done');
    });
    forgetWorktreeReads(workspace.id);
    return;
  }
  const gate = item.gate_results?.find(gateFailed),
    // The tail of the output, so the session that reads it need not rerun the command.
    tail = gate?.output.trimEnd().split('\n').slice(-20).join('\n').slice(-1500),
    { conflicts, conflict_commits, allowed_gate_files } = item as {
      conflicts?: string[];
      conflict_commits?: string[];
      allowed_gate_files?: Record<string, string>;
    };
  ctx.store.transaction(() => {
    const current = ctx.store.must<Session>('sessions', session.id),
      reason = item.reason ?? item.state;
    const next = ctx.store.update(
      'sessions',
      {
        ...current,
        ...(allowed_gate_files ? { allowed_gate_files } : {}),
        merge: {
          state: 'blocked' as const,
          reason,
          ...(conflicts ? { conflicts } : {}),
          ...(conflict_commits ? { conflict_commits } : {}),
          ...(gate
            ? {
                gate: {
                  name: gate.name,
                  output: gate.output,
                  ...(gate.tests ? { tests: gate.tests } : {}),
                },
              }
            : {}),
          ...(gate?.failure_class ? { failure_class: gate.failure_class } : {}),
        },
      },
      current.revision,
    );
    recordSessionLanding(ctx, next, item.state, reason);
    ctx.store.event(
      item.reason === 'cancelled' ? 'session.merge_cancelled' : 'session.merge_blocked',
      next,
      next.project_id,
      next.merge,
    );
    if (item.reason !== 'cancelled') {
      unsnooze(ctx, session.id, 'merge_blocked');
      notifyMergeWatcher(
        ctx,
        next,
        `did not land: ${reason}${
          gate
            ? `; the gate command "${gate.name}" failed${
                gate.exit_code !== null ? ` with exit code ${gate.exit_code}` : ''
              }${tail ? `, its output ending:\n${tail}\n` : ''}`
            : ''
        }`,
        jobId,
      );
    }
    ctx.store.mark(jobId, 'done');
  });
}

type WorktreeState = {
  clean: boolean;
  head: string;
  unmerged: boolean;
  dirtyPaths: string[];
  gitDir?: string;
  folderRanges?: CommitRange[];
};
type SourceState = { branch: string | null; clean: boolean };

/**
 * Whether the worktree has no uncommitted or untracked files, its HEAD, and whether its index has
 * unresolved conflicts; null when Git cannot read them.
 */
function worktreeStateOf(status: GitResult): WorktreeState | null {
  const current = branchStatus(status);
  // A branch without commits has no HEAD commit.
  if (!current || current.head === '(initial)') return null;
  return {
    clean: current.uncommitted === 0,
    head: current.head,
    unmerged: current.unmerged > 0,
    dirtyPaths: current.dirtyPaths,
  };
}

/** The source repository's checked-out branch, null when HEAD is detached, and whether its tracked files are unedited. */
export function sourceStateOf(status: GitResult): SourceState | null {
  const current = branchStatus(status);
  return current && { branch: current.branch, clean: current.uncommitted === 0 };
}

/** Reads of the repository states a merge admits on, undefined when the state is not known. */
interface MergeReads {
  worktree: (workspace: Workspace) => WorktreeState | undefined;
  source: (workspace: Workspace) => SourceState | undefined;
}

export async function readMergeWorktree(
  ctx: ControlContext,
  session: Session,
  workspace: Workspace,
  activity?: number,
) {
  const inPlace = workspace.kind === 'in_place';
  const status = await readStatus(
    workspace.path,
    await worktreeStatusArgs(inPlace),
    workspace.id,
    activity,
  );
  const worktree = worktreeStateOf(status);
  if (inPlace && worktree) {
    worktree.gitDir = (await git(workspace.path, ['rev-parse', '--absolute-git-dir'])).trim();
    worktree.folderRanges = await reachableFolderRanges(
      workspace.path,
      folderWork(ctx, session.id).ranges,
      worktree.head,
    );
    if (!worktree.clean) {
      const untracked = status.stdout
        .toString()
        .split('\0')
        .filter((record) => record.startsWith('? '))
        .map((record) => record.slice(2));
      worktree.dirtyPaths = await folderDirtyPaths(workspace.path, untracked);
    }
  }
  return worktree;
}

/** Reads both repository states a merge of the workspace admits on, at once and asynchronously. */
async function readMergeStates(
  ctx: ControlContext,
  session: Session,
  workspace: Workspace,
): Promise<MergeReads> {
  const source = workspace.source ?? workspace.path;
  // Admission reads both afresh; later display reads share these runs.
  const [worktree, sourceState] = await Promise.all([
    readMergeWorktree(ctx, session, workspace, Infinity),
    readStatus(source, SOURCE_STATUS, workspace.id, Infinity).then(sourceStateOf),
  ]);
  return {
    worktree: () => {
      requireThat(worktree, 'workspace_read_failed', 'Worktree status could not be read');
      return worktree;
    },
    source: () => {
      requireThat(
        sourceState,
        'workspace_read_failed',
        'Source repository status could not be read',
      );
      return sourceState;
    },
  };
}

/** Knows no repository state, so admission stops where it would read one. */
const unreadMergeReads: MergeReads = {
  worktree: () => undefined,
  source: () => undefined,
};

const MERGE_READ_MS = 2000;

/** The last asynchronous read of a repository state; state is undefined until one completes. */
interface MergeStateRead<T> {
  at: number;
  state?: T | null;
  refresh?: Promise<boolean>;
}

/** The needs-you merge actions' reads, of sessions' worktrees by session id and of source repositories by path. */
const worktreeMergeReads = new Map<string, MergeStateRead<WorktreeState>>(),
  sourceMergeReads = new Map<string, MergeStateRead<SourceState>>();

const cachedMergeReads = (session: Session): MergeReads => ({
  worktree: () => worktreeMergeReads.get(session.id)?.state ?? undefined,
  source: (workspace) =>
    sourceMergeReads.get(workspace.source ?? workspace.path)?.state ?? undefined,
});

/** Reads key's state again unless it was read under MERGE_READ_MS ago or is being read; true when it moved. */
function refreshMergeState<T>(
  reads: Map<string, MergeStateRead<T>>,
  key: string,
  read: () => Promise<T | null>,
): Promise<boolean> {
  const known = reads.get(key);
  if (known?.refresh) return known.refresh;
  if (known && Date.now() - known.at < MERGE_READ_MS) return Promise.resolve(false);
  const refresh = read().then((state) => {
    reads.set(key, { at: Date.now(), state });
    return JSON.stringify(state) !== JSON.stringify(known?.state);
  });
  reads.set(key, { ...(known ?? { at: 0 }), refresh });
  return refresh;
}

/**
 * Reads asynchronously the repository states of the project's blocked merges, which needsYou shows
 * from this cache alone; emits workspace.repository_changed when a state moved.
 */
export function prefetchMergeReads(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
): Promise<void> {
  // needsYou serves only user and planner principals.
  if (p.role !== 'user' && p.role !== 'planner') return Promise.resolve();
  projectAccess(ctx, p, projectId, 'project.read');
  const reads = ctx.store
    .list<Session>('sessions')
    .filter(
      (session) =>
        session.project_id === projectId &&
        session.merge?.state === 'blocked' &&
        session.workspace_id,
    )
    .flatMap((session) => {
      const workspace = ctx.store.get<Workspace>('workspaces', session.workspace_id!);
      if (
        !workspace ||
        (workspace.kind === 'in_place' && !session.in_place) ||
        !workspaceReady(workspace)
      )
        return [];
      const source = workspace.source ?? workspace.path;
      return [
        refreshMergeState(worktreeMergeReads, session.id, () =>
          readMergeWorktree(ctx, session, workspace),
        ),
        refreshMergeState(sourceMergeReads, source, async () =>
          sourceStateOf(await readStatus(source, SOURCE_STATUS, workspace.id)),
        ),
      ];
    });
  const work: Promise<void> = Promise.all(reads)
    .then((moved) => {
      if (ctx.closing || !moved.includes(true)) return;
      // Clients read the needs-you items again only after an event.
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
  return work;
}

const MERGE_STATE_UNKNOWN = {
  code: 'workspace_read_failed',
  message: 'The repository states are not read yet',
};

const UNCOMMITTED = {
  code: 'uncommitted_changes',
  message: 'Commit or remove the uncommitted and untracked files first',
};

const UNRESOLVED = {
  code: 'unresolved_conflicts',
  message: 'Resolve the conflicted files in the worktree first',
};

/** The first admission block; a repository state read does not know blocks as unknown. */
export function mergeBlockedReason(
  ctx: ControlContext,
  session: Session,
  read: Pick<MergeReads, 'worktree' | 'source'>,
  allowShared?: string[],
): { code: string; message: string; details?: Record<string, unknown> } | undefined {
  const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id!);
  if (workspace.kind === 'in_place' && !session.in_place)
    return { code: 'invalid_state', message: NO_MERGE_GATE };
  if (
    session.state === 'running' ||
    session.stop_pending ||
    session.merge?.state === 'running' ||
    runningGates(ctx).has(session.id)
  )
    return { code: 'resource_busy', message: 'Wait for the current turn, merge or gate run' };
  if (session.state !== 'open') return { code: 'invalid_state', message: 'Session is not open' };
  if (session.stop_requested)
    return { code: 'invalid_state', message: 'Session is being discarded' };
  if (!workspaceReady(workspace))
    return { code: 'invalid_state', message: 'Worktree is not ready' };
  const worktree = read.worktree(workspace);
  if (!worktree) return MERGE_STATE_UNKNOWN;
  // Committing them would record the files with their conflict markers as resolved.
  const operation = session.in_place && gitOperationInProgress(worktree.gitDir!);
  if (worktree.unmerged && (session.in_place || commitsOnMerge(ctx, session)))
    return operation
      ? {
          code: UNRESOLVED.code,
          message: `Resolve the conflicted files and finish the Git ${operation} before landing`,
        }
      : UNRESOLVED;
  if (session.in_place) {
    if (operation)
      return {
        code: 'invalid_state',
        message: `Finish the in-progress Git ${operation} before landing`,
      };
    return landBlockedReason(ctx, session, workspace, worktree, allowShared);
  }
  const { clean, head } = worktree;
  // Pantheon commits for a session the user opened when the user merges it; other session agents commit their own work.
  if (!clean && !commitsOnMerge(ctx, session)) return UNCOMMITTED;
  if (clean && head === workspace.base_sha)
    return { code: 'no_changes', message: 'The worktree has no commits to merge' };
  const source = read.source(workspace);
  if (!source) return MERGE_STATE_UNKNOWN;
  if (source.branch === null)
    return {
      code: 'source_detached',
      message: 'Check out a branch in the source repository first',
    };
  if (workspace.source_branch !== undefined && source.branch !== workspace.source_branch)
    return {
      code: 'target_branch_changed',
      message: `The source repository has ${source.branch} checked out, but the session started from ${workspace.source_branch}; check out ${workspace.source_branch} first`,
    };
  if (!source.clean)
    return {
      code: 'source_dirty',
      message: 'Commit or discard the edited tracked files in the source repository first',
    };
}

/**
 * Why a session opened in the project folder cannot land: landing commits uncommitted files first,
 * and a clean folder lands only commits past its base the gates passed on.
 */
function landBlockedReason(
  ctx: ControlContext,
  session: Session,
  workspace: Workspace,
  { clean, head, dirtyPaths, folderRanges }: WorktreeState,
  allowShared?: string[],
) {
  const work = folderWork(ctx, session.id);
  const committing = !clean && dirtyPaths.some((path) => work.paths.has(path));
  if (!committing && !folderRanges?.length)
    return { code: 'no_changes', message: 'The session has no commits to land' };
  const shared = sharedFolderPaths(ctx, session, work.paths, dirtyPaths, allowShared);
  if (shared) return shared;
  if (committing) return;
  const commands = gateCommands(
    ctx,
    ctx.store.must<Project>('projects', session.project_id),
    workspace,
    session,
  );
  if (!commands?.length) return;
  const checked = ctx.store
    .kindEvents(session.project_id, ['session.gate_checked'])
    .findLast((event) => event.aggregate_id === session.id)?.payload as
    | { commit: string; check_spec_hash: string; results: NonNullable<LandingItem['gate_results']> }
    | undefined;
  if (
    !checked ||
    checked.commit !== head ||
    checked.check_spec_hash !== hash(commands) ||
    checked.results.some(gateFailed)
  )
    return {
      code: 'gate_required',
      message: 'Run the gates on the current commit and let them pass first',
    };
}

/**
 * Preconditions shared by merge admission and the needs-you retry action; cached reads only the
 * repository states prefetchMergeReads last read, and given reads are states read already.
 */
export function requireMergeReady(
  ctx: ControlContext,
  session: Session,
  cached: true | MergeReads = unreadMergeReads,
  allowShared?: string[],
): void {
  const reads = cached === true ? cachedMergeReads(session) : cached;
  const blocked = mergeBlockedReason(ctx, session, reads, allowShared);
  if (blocked) throw new DomainError(blocked.code, blocked.message, blocked.details);
}

/**
 * Queues the merge of an open, clean worktree with commits; without a cause it was started
 * automatically; reads are the repository states read already.
 */
function admitMerge(
  ctx: ControlContext,
  session: Session,
  cause: string | undefined,
  reason: string | undefined,
  reads: MergeReads,
  allowGateChange?: boolean,
  botId?: string,
): Session {
  requireMergeReady(ctx, session, reads);
  // Only prepareRequestedMerge commits first, so any other merge of uncommitted files would leave them behind.
  const worktree = reads.worktree(ctx.store.must<Workspace>('workspaces', session.workspace_id!));
  requireThat(session.in_place || worktree!.clean, UNCOMMITTED.code, UNCOMMITTED.message);
  requireThat(
    workflowPolicy(ctx, session.project_id).gate_runner !== 'session' || !onDevice(session),
    'unsupported_capability',
    'Remote session gates cannot return bounded command exit codes',
  );
  const next = ctx.store.update(
    'sessions',
    {
      ...session,
      gate_run: undefined,
      merge: {
        state: 'running' as const,
        ...(allowGateChange ? { allow_gate_change: true } : {}),
        ...(botId ? { bot_id: botId } : {}),
      },
    },
    session.revision,
  );
  ctx.store.event(
    'session.merge_started',
    next,
    next.project_id,
    { ...(cause ? {} : { auto: true }), ...(reason ? { reason } : {}) },
    cause,
  );
  ctx.store.enqueue('session.merge', { session_id: session.id });
  return next;
}

/** session.gates.run's checks before git. */
function gateRunRequest(ctx: ControlContext, p: Principal, c: Command) {
  requireThat(p.role === 'user', 'permission_denied', 'Only user can run the session gates');
  const cause = c.command_id,
    input = inputSchemas['session.gates.run'].parse(c.input),
    session = ctx.store.must<Session>('sessions', input.session_id);
  projectAccess(ctx, p, session.project_id, c.type);
  requireThat(
    session.workspace_id && !session.outcome,
    'invalid_state',
    'Only an unfinished worktree session can run its gates',
  );
  refuseAdopted(ctx, session, NO_MERGE_GATE);
  revision(ctx, c, session);
  requireThat(session.merge?.state !== 'running', 'invalid_state', 'Session is being merged');
  const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id);
  requireThat(workspaceReady(workspace), 'invalid_state', 'Worktree is not ready');
  const configured = gateCommands(
    ctx,
    ctx.store.must<Project>('projects', session.project_id),
    workspace,
    session,
  );
  requireThat(configured?.length, 'invalid_state', 'No gate or acceptance commands are configured');
  const inWorktree = workflowPolicy(ctx, session.project_id).gate_runner === 'session';
  requireThat(
    !inWorktree || !onDevice(session),
    'unsupported_capability',
    'Remote session gates cannot return bounded command exit codes',
  );
  // A turn's edits in the live worktree would fail the gate command that ran beside them.
  requireThat(
    !inWorktree || (session.state !== 'running' && !nativeTurnActive(ctx, session)),
    'invalid_state',
    'Run the session gates between turns',
  );
  const running = runningGates(ctx);
  requireThat(
    !running.has(session.id) && !gateOperationActive(session),
    'resource_busy',
    'The session gates are already running',
  );
  return { cause, input, session, workspace, configured, running };
}

/** The worktree HEAD a gate run checks, and for a retry whether the worktree is clean. */
type GateRunHead = { head: string; clean?: boolean } | null;

/** Reads HEAD outside the transaction; a retry reads it with the status that tells it is clean. */
export function prepareGateRun(ctx: ControlContext, p: Principal, c: Command): Promise<Handler> {
  const { input, workspace } = gateRunRequest(ctx, p, c);
  const read: Promise<GateRunHead> = input.only_failed
    ? worktreeStatusArgs()
        .then((args) => runGit(workspace.path, args, undefined, true))
        .then(worktreeStateOf)
    : runGit(workspace.path, HEAD_COMMIT, undefined, true).then((result) => {
        const head = headOf(result);
        return head === null ? null : { head };
      });
  return read.then((worktree) => (ctx, p, c) => runSessionGates(ctx, p, c, worktree));
}

function runSessionGates(
  ctx: ControlContext,
  p: Principal,
  c: Command,
  worktree: GateRunHead,
): Session {
  const { cause, input, session, workspace, configured, running } = gateRunRequest(ctx, p, c);
  requireThat(worktree, 'workspace_read_failed', 'Worktree HEAD could not be read');
  let commands = configured;
  let previous: NonNullable<LandingItem['gate_results']> = [];
  if (input.only_failed) {
    const events = ctx.store
      .kindEvents(session.project_id, ['session.gate_started', 'session.gate_checked'])
      .filter((event) => event.aggregate_id === session.id);
    const checked = events.findLast((event) => event.kind === 'session.gate_checked');
    requireThat(checked, 'gate_retry_unavailable', 'No previous gate run to retry');
    const payload = checked.payload as { commit: string; results: typeof previous };
    requireThat(
      payload.commit === worktree.head && worktree.clean,
      'gate_retry_unavailable',
      'Retrying failed gates requires the same HEAD and a clean worktree',
    );
    requireThat(
      payload.results.some(gateFailed),
      'gate_retry_unavailable',
      'The previous gate run has no failed steps',
    );
    const previousChecked = events.findLast(
      (event) => event.kind === 'session.gate_checked' && event.sequence < checked.sequence,
    );
    const started = events.findLast(
      (event) =>
        event.kind === 'session.gate_started' &&
        event.sequence < checked.sequence &&
        event.sequence > (previousChecked?.sequence ?? 0),
    );
    commands =
      (started?.payload as { commands?: typeof commands } | undefined)?.commands ?? commands;
    previous = payload.results;
  }
  const runId = id();
  const next = ctx.store.update(
    'sessions',
    {
      ...session,
      gate_run: { id: runId, state: 'running' as const, started_at: ctx.store.now() },
    },
    session.revision,
  );
  ctx.store.event(
    'session.gate_run_requested',
    next,
    next.project_id,
    { run_id: runId, commands },
    cause,
  );
  running.add(session.id);
  const committed = afterCommit(ctx);
  let passed = false;
  const completion = Promise.resolve()
    .then(() =>
      committed()
        ? checkGates(
            ctx,
            sessionOwner(ctx, next, runId),
            workspace,
            workspace.source ?? workspace.path,
            commands,
            worktree.head,
            previous,
          )
        : undefined,
    )
    .then((results) => {
      if (committed()) finishGateRun(ctx, session.id, runId);
      passed = !!results?.length && !results.some(gateFailed);
    })
    .catch((error: unknown) => {
      if (committed()) finishGateRun(ctx, session.id, runId, error);
    })
    .finally(() => {
      running.delete(session.id);
      if (passed && committed() && !ctx.closing)
        retryMergeAfterGates(ctx, session.id, worktree.head, c.command_id);
      ctx.completions.delete(completion);
      if (!ctx.closing) ctx.changed();
    });
  ctx.completions.add(completion);
  return next;
}

/** The merge_started reason of a merge retried after a gate run passed. */
const GATES_PASSED = 'gates_passed';

/**
 * After a user's gate run passed on commit, merges again once the session whose merge a failed gate
 * blocked on that same commit, with the checks of a user merge; a blocked retry is not retried.
 */
function retryMergeAfterGates(
  ctx: ControlContext,
  sessionId: string,
  commit: string,
  cause: string,
): void {
  const blocked = () => {
    const session = ctx.store.must<Session>('sessions', sessionId);
    if (
      session.merge?.state !== 'blocked' ||
      session.merge.reason !== 'gate_failed' ||
      session.archived_at
    )
      return;
    const events = ctx.store
      .kindEvents(session.project_id, ['session.merge_started', 'session.gate_checked'])
      .filter((event) => event.aggregate_id === sessionId);
    const started = events.findLast((event) => event.kind === 'session.merge_started')?.payload as
      { auto?: boolean; reason?: string } | undefined;
    // The merge's own gate runs carry no run id.
    const failed = events.findLast(
      (event) =>
        event.kind === 'session.gate_checked' && !(event.payload as { run_id?: string }).run_id,
    )?.payload as { commit: string } | undefined;
    if (!started || started.reason === GATES_PASSED || failed?.commit !== commit) return;
    return { session, auto: started.auto === true };
  };
  const found = blocked();
  if (!found) return;
  const workspace = ctx.store.must<Workspace>('workspaces', found.session.workspace_id!);
  const work: Promise<void> = readMergeStates(ctx, found.session, workspace)
    .then((reads) => {
      if (ctx.closing) return;
      try {
        ctx.store.transaction(() => {
          const again = blocked();
          if (!again || reads.worktree(workspace)?.head !== commit) return;
          admitMerge(ctx, again.session, again.auto ? undefined : cause, GATES_PASSED, reads);
        });
      } catch (error) {
        // A session no longer ready to merge keeps its blocked merge.
        if (!(error instanceof DomainError)) throw error;
      }
      ctx.changed();
    })
    .catch((error: unknown) => ctx.diagnostic(error))
    .finally(() => ctx.completions.delete(work));
  ctx.completions.add(work);
}

/** The session a session.merge queues, checked without git, and the admission that queues it. */
type MergeRequest = {
  session: Session;
  botId?: string;
  admit: (reads: MergeReads) => Session;
};

export function mergeRequest(ctx: ControlContext, p: Principal, c: Command): MergeRequest {
  const input = c.input as ReturnType<(typeof inputSchemas)['session.merge']['parse']>;
  const bot = callerBot(ctx, p);
  requireThat(
    bot
      ? !input.allow_gate_change && !input.allow_shared_paths
      : p.role === 'user' && (!input.allow_shared_paths || !p.session_id),
    'permission_denied',
    bot ? 'Only user can allow a gate change or shared paths' : 'Only user can merge a session',
  );
  requireThat(input.session_id, 'invalid_request', 'Name the session to merge');
  const cause = c.command_id,
    session = ctx.store.must<Session>('sessions', input.session_id);
  projectAccess(ctx, p, session.project_id, c.type);
  if (bot) {
    userOrBot(ctx, p, session.project_id, 'land');
    requireThat(directs(ctx, p, session), 'permission_denied', 'Merge only a session you own');
  }
  requireThat(
    session.workspace_id && !session.outcome,
    'invalid_state',
    'Only an unfinished worktree session can be merged',
  );
  refuseAdopted(ctx, session, NO_MERGE_GATE);
  revision(ctx, c, session);
  return {
    session,
    botId: bot?.id,
    admit: (reads) =>
      admitMerge(ctx, session, cause, undefined, reads, input.allow_gate_change, bot?.id),
  };
}

/**
 * conductor.ready's merge of the conductor's own session or of a session it spawned, refused and
 * admitted as the user's merge is; c's expected revision is the session's.
 */
export function prepareReadyMerge(
  ctx: ControlContext,
  c: Command,
  sessionId: string,
  botId?: string,
): Promise<(ctx: ControlContext) => Session> {
  return prepareRequestedMerge(ctx, c, (ctx) => {
    const session = ctx.store.must<Session>('sessions', sessionId);
    requireThat(
      session.workspace_id && !session.outcome,
      'invalid_state',
      'Only an unfinished worktree session can be merged',
    );
    refuseAdopted(ctx, session, NO_MERGE_GATE);
    // A review can end with blocking findings between the declaration and this merge.
    requireNoBlockingReview(ctx, session.id);
    return {
      session,
      botId,
      admit: (reads) => admitMerge(ctx, session, c.command_id, undefined, reads, undefined, botId),
    };
  });
}

/** Prepares the merge of the session request checks; request checks it again in the admitting transaction. */
export function prepareRequestedMerge(
  ctx: ControlContext,
  c: Command,
  request: (ctx: ControlContext) => MergeRequest,
): Promise<(ctx: ControlContext) => Session> {
  const { session } = request(ctx);
  requireThat(!mergesPreparing(ctx).has(session.id), 'invalid_state', 'Session is being merged');
  const blocked = mergeBlockedReason(ctx, session, unreadMergeReads);
  if (blocked && blocked !== MERGE_STATE_UNKNOWN)
    throw new DomainError(blocked.code, blocked.message);
  const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id!);
  if (session.in_place) {
    const preparing = mergesPreparing(ctx);
    preparing.add(session.id);
    return prepareLand(ctx, c, session, workspace, request).finally(() =>
      preparing.delete(session.id),
    );
  }
  return readMergeStates(ctx, session, workspace).then(async (reads) => {
    if (commitsOnMerge(ctx, session) && !reads.worktree(workspace)?.clean) {
      requireMergeReady(ctx, ctx.store.must<Session>('sessions', session.id), reads);
      // The merge's gates then check the new commit.
      const worktree = await commitHolding(ctx, c, session, workspace);
      reads = { ...reads, worktree: () => worktree };
    }
    return (ctx) => request(ctx).admit(reads);
  });
}

/**
 * Commits the session's uncommitted files while it takes no turn or other merge, if the command's
 * revision is still the session's.
 */
async function commitHolding(
  ctx: ControlContext,
  c: Command,
  session: Session,
  workspace: Workspace,
): Promise<WorktreeState> {
  const preparing = mergesPreparing(ctx);
  revision(ctx, c, ctx.store.must<Session>('sessions', session.id));
  requireThat(!preparing.has(session.id), 'invalid_state', 'Session is being merged');
  preparing.add(session.id);
  try {
    return await commitUncommitted(session, workspace);
  } finally {
    preparing.delete(session.id);
  }
}

/**
 * Commits the workspace's uncommitted and untracked files under the session title, unless adding
 * them stages nothing; its state after. A failed commit puts the index back as it was.
 */
async function commitUncommitted(session: Session, workspace: Workspace): Promise<WorktreeState> {
  try {
    const tree = await runGit(workspace.path, ['write-tree'], undefined, true);
    requireThat(
      tree.exit_code === 0,
      'commit_failed',
      tree.stderr.toString() || 'git write-tree failed',
    );
    const added = await userGit(workspace.path, ['add', '--all']);
    requireThat(added.ok, 'commit_failed', added.output || 'git add failed');
    const staged = await runGit(
      workspace.path,
      ['diff', '--cached', '--quiet', 'HEAD', '--'],
      undefined,
      true,
    );
    if (staged.exit_code !== 0) {
      const committed = await userGit(workspace.path, [
        'commit',
        '--quiet',
        '-m',
        session.title || 'Pantheon session',
      ]);
      if (!committed.ok) {
        await runGit(workspace.path, ['read-tree', tree.stdout.toString().trim()], undefined, true);
        throw new DomainError('commit_failed', committed.output || 'git commit failed');
      }
    }
    const state = worktreeStateOf(
      await runGit(workspace.path, await worktreeStatusArgs(), undefined, true),
    );
    requireThat(state, 'workspace_read_failed', 'Worktree status could not be read');
    return state;
  } finally {
    forgetWorktreeReads(workspace.id);
  }
}

/**
 * Lands a session opened in the project folder on its current branch without moving it: commits
 * the uncommitted files under the session title first, which moves HEAD off the commit the gates
 * passed on, so with gate commands that land stops until the gates pass on the new commit.
 */
async function prepareLand(
  ctx: ControlContext,
  c: Command,
  session: Session,
  workspace: Workspace,
  request: (ctx: ControlContext) => MergeRequest,
): Promise<(ctx: ControlContext) => Session> {
  const input =
    c.type === 'session.merge'
      ? (c.input as ReturnType<(typeof inputSchemas)['session.merge']['parse']>)
      : undefined;
  const allowShared = input?.allow_shared_paths;
  const byBot = request(ctx).botId !== undefined;
  await observeFolder(ctx, session, 'read');
  let reads = await readMergeStates(ctx, session, workspace);
  const check = () => {
    request(ctx);
    requireMergeReady(ctx, ctx.store.must<Session>('sessions', session.id), reads, allowShared);
  };
  check();
  let worktree = reads.worktree(workspace)!;
  const work = folderWork(ctx, session.id);
  const dirty = worktree.dirtyPaths.filter((name) => work.paths.has(name));
  let committed: Awaited<ReturnType<typeof commitFolderWork>>;
  if (dirty.length) {
    try {
      committed = await commitFolderWork(ctx, workspace, session, dirty, check);
      reads = await readMergeStates(ctx, session, workspace);
    } finally {
      forgetWorktreeReads(workspace.id);
    }
  }
  const previousDirty = new Set(worktree.dirtyPaths);
  worktree = reads.worktree(workspace)!;
  const ranges = worktree.folderRanges!;
  const base = ranges[0]?.from_sha ?? session.in_place!.base_sha!;
  const tip = ranges.at(-1)?.to_sha ?? base;
  const project = ctx.store.must<Project>('projects', session.project_id),
    commands = gateCommands(ctx, project, workspace, session),
    gateRequired = !!committed && !!commands?.length,
    leftover =
      committed &&
      (committed.leftover || worktree.dirtyPaths.some((name) => !previousDirty.has(name)));
  const files: ReturnType<typeof numstatFiles> = [],
    commits: string[] = [];
  for (const range of ranges) {
    const [numstat, landed] = await Promise.all([
      runGit(
        workspace.path,
        ['diff', '--numstat', '-z', range.from_sha, range.to_sha],
        undefined,
        true,
      ),
      git(workspace.path, [
        'rev-list',
        ...(range.include_merged ? [] : ['--first-parent']),
        `${range.from_sha}..${range.to_sha}`,
        '--',
      ]),
    ]);
    if (numstat.exit_code === 0) files.push(...numstatFiles(numstat.stdout));
    commits.push(...landed.trim().split('\n').filter(Boolean));
  }
  // The gate runs on the actual checkout, including changes to gate files made outside these turns.
  const allowed = input?.allow_gate_change;
  const gateBase = session.in_place!.base_sha!;
  const changed = await runGit(
    workspace.path,
    ['diff', '--name-only', '-z', '--no-renames', gateBase, worktree.head],
    undefined,
    true,
  );
  const unread =
    changed.exit_code !== 0
      ? `git_failed: ${changed.stderr.toString().trim().split('\n')[0] || 'git diff failed'}`
      : undefined;
  const changedFiles = unread ? [] : nulList(changed.stdout);
  const configuration = agentConfiguration(changedFiles);
  const guarded =
    allowed || unread
      ? []
      : [
          ...new Set([
            ...(await changedGateFiles(
              project,
              workspace.source!,
              workspace.path,
              [gateBase, worktree.head],
              changedFiles,
              commands,
            )),
            ...(byBot
              ? await botGateFiles(
                  workspace.path,
                  `${gateBase}..${worktree.head}`,
                  changedFiles,
                  commands,
                )
              : []),
          ]),
        ];
  return (ctx) => {
    const { session } = request(ctx);
    // A gate the user removed or turned off since that run no longer holds the landing.
    const results = sessionGateResults(ctx, session.project_id, session.id, worktree.head)?.filter(
      (gate) => commands?.some((command) => command.name === gate.name),
    );
    const dropped = allowed
      ? undefined
      : droppedTests(
          ctx,
          session.project_id,
          workspace.source!,
          reads.source(workspace)?.branch,
          results,
        );
    if (leftover || gateRequired || unread || configuration.length || guarded.length || dropped) {
      const merge = leftover
        ? { state: 'blocked' as const, reason: UNCOMMITTED.code }
        : gateRequired
          ? { state: 'blocked' as const, reason: 'gate_required' }
          : unread
            ? { state: 'blocked' as const, reason: unread }
            : configuration.length
              ? { state: 'blocked' as const, reason: 'protected_paths', conflicts: configuration }
              : guarded.length
                ? { state: 'blocked' as const, reason: 'gate_files_changed', conflicts: guarded }
                : { state: 'blocked' as const, reason: dropped! };
      const next = ctx.store.update('sessions', { ...session, merge }, session.revision);
      recordSessionLanding(ctx, next, 'blocked', merge.reason);
      ctx.store.event('session.merge_blocked', next, next.project_id, next.merge, c.command_id);
      unsnooze(ctx, session.id, 'merge_blocked', c.command_id);
      notifyMergeWatcher(ctx, next, `did not land: ${merge.reason}`, c.command_id);
      return next;
    }
    requireMergeReady(
      ctx,
      session,
      { ...reads, worktree: () => ({ ...worktree, clean: true }) },
      allowShared,
    );
    // A conductor stays open in the folder; the landed commit is the base of its next work.
    const next = ctx.store.update(
      'sessions',
      session.conductor
        ? {
            ...session,
            in_place: { ...session.in_place, base_sha: worktree.head },
            merge: undefined,
          }
        : { ...session, state: 'closed' as const, outcome: 'merged' as const, merge: undefined },
      session.revision,
    );
    recordSessionLanding(ctx, next, 'landed', null, worktree.head, commits);
    ctx.store.event(
      'session.merged',
      next,
      next.project_id,
      {
        branch: reads.source(workspace)!.branch,
        source: workspace.source,
        from_sha: base,
        to_sha: tip,
        ...(ranges.length > 1 || ranges[0]?.include_merged ? { segments: ranges } : {}),
        files: new Set(files.map((f) => f.path)).size,
        additions: files.reduce((sum, file) => sum + (file.additions ?? 0), 0),
        deletions: files.reduce((sum, file) => sum + (file.deletions ?? 0), 0),
        in_place: true,
      },
      c.command_id,
    );
    settleMilestones(ctx, next.project_id, c.command_id);
    recordGateBaseline(
      ctx,
      next,
      next.project_id,
      workspace.source!,
      reads.source(workspace)!.branch!,
      results,
      commands,
    );
    if (session.conductor) {
      forgetWorktreeReads(workspace.id);
      notifyMergeWatcher(
        ctx,
        next,
        `landed on ${reads.source(workspace)!.branch} at ${worktree.head}`,
        c.command_id,
      );
      return next;
    }
    unsnooze(ctx, session.id, 'session_ended', c.command_id);
    if (readUserConfig(ctx.userConfigDir).auto_archive_merged)
      archiveSession(ctx, session.id, c.command_id);
    forgetWorktreeReads(workspace.id);
    // The idle native process closes once the session is recorded closed.
    const recorded = afterCommit(ctx);
    const closing: Promise<void> = Promise.resolve()
      .then(async () => {
        if (recorded()) await closeNativeProcesses(ctx, session.id);
      })
      .finally(() => ctx.completions.delete(closing));
    ctx.completions.add(closing);
    return next;
  };
}

/** After a ready session's last queued turn completes normally, merges it; see mergeReadyAfterTurn. */
export function autoMergeAfterTurn(ctx: ControlContext, sessionId: string): void {
  if (ctx.closing) return;
  let reading = autoMergeReads.get(ctx);
  if (!reading) autoMergeReads.set(ctx, (reading = new Set()));
  if (ctx.store.must<Session>('sessions', sessionId).ready)
    mergeReadyAfterTurn(ctx, sessionId, reading);
}

// The automatic merges after turns that still read their repository states.
const autoMergeReads = new WeakMap<ControlContext, Set<Promise<void>>>();

/** Waits for the automatic merges after turns to read their repository states and admit. */
export async function autoMergesRead(ctx: ControlContext): Promise<void> {
  await Promise.allSettled([...(autoMergeReads.get(ctx) ?? [])]);
}

/**
 * Merges a conductor's own work as the user's merge does once the turns queued behind the turn
 * that declared it ready have ended too; a declaring turn that did not complete only drops the
 * declaration. A refused merge is told to the conductor.
 */
function mergeReadyAfterTurn(
  ctx: ControlContext,
  sessionId: string,
  reading: Set<Promise<void>>,
): void {
  const ready = ctx.store.must<Session>('sessions', sessionId).ready!;
  const session = ctx.store.transaction(() => {
    const declared = ctx.store.must<Session>('sessions', sessionId);
    return ctx.store.update('sessions', { ...declared, ready: undefined }, declared.revision);
  });
  if (ctx.store.get<SessionTurn>('session_turns', ready.turn_id)?.state !== 'completed') return;
  const c: Command = {
    protocol_version: PROTOCOL_VERSION,
    command_id: ready.command_id,
    idempotency_key: ready.command_id,
    actor: sessionId,
    expected_revision: session.revision,
    type: 'conductor.ready',
    input: {},
  };
  const work: Promise<void> = Promise.resolve()
    .then(() => {
      const refused = ready.bot_id && sessionBotRefusal(ctx, session, ready.bot_id, 'land');
      if (!refused) return prepareReadyMerge(ctx, c, sessionId, ready.bot_id);
      ctx.store.transaction(() => {
        const current = ctx.store.must<Session>('sessions', sessionId);
        const next = ctx.store.update(
          'sessions',
          { ...current, merge: { state: 'blocked' as const, reason: refused } },
          current.revision,
        );
        recordSessionLanding(ctx, next, 'blocked', refused);
        ctx.store.event('session.merge_blocked', next, next.project_id, next.merge, c.command_id);
        unsnooze(ctx, sessionId, 'merge_blocked', c.command_id);
        notifyMergeWatcher(ctx, next, `did not land: ${refused}`, c.command_id);
      });
    })
    .then((admit) => {
      if (admit && !ctx.closing) ctx.store.transaction(() => admit(ctx));
    })
    .catch((error: unknown) => {
      if (!(error instanceof DomainError)) return ctx.diagnostic(error);
      ctx.store.transaction(() =>
        notifyMergeWatcher(
          ctx,
          ctx.store.must<Session>('sessions', sessionId),
          `did not land: ${error.code} (${error.message})`,
          c.command_id,
        ),
      );
    })
    .finally(() => {
      ctx.changed();
      reading.delete(work);
      ctx.completions.delete(work);
    });
  reading.add(work);
  ctx.completions.add(work);
}
