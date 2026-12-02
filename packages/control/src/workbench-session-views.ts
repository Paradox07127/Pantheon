import { folderWork, observeFolder } from './folder-changes.js';
import { TURN_ENDS } from './lifecycle-events.js';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import {
  hash,
  requireThat,
  type Approval,
  type Event,
  type Principal,
  type Project,
  type LandingItem,
  type Session,
  type SessionComment,
  type SessionTurn,
  type Workspace,
} from '@pantheon/domain';
import type {
  ProjectTimeline,
  SessionActivity as ProtocolSessionActivity,
  SessionPreflight,
} from '@pantheon/protocol';
import { projectAccess, type ControlContext } from './context.js';
import { globalExcludes } from './checkpoint.js';
import { nulList, runGit } from './git.js';
import { mergePreview } from './merge-preview.js';
import { gateCommands, gateFailed } from './landing.js';
import { ownWorkspaceOnly } from './workspace-files.js';
import {
  commitsOnLand,
  NO_MERGE_GATE,
  refuseAdopted,
  sessionActivity,
  sessionBase,
} from './workbench-session-common.js';
import { mergeBlockedReason, readMergeWorktree, sourceStateOf } from './workbench-merge.js';
import { readStatus, SOURCE_STATUS, UNTRACKED } from './workbench-worktree-reads.js';

export function projectTimeline(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
  since?: string,
): ProjectTimeline {
  projectAccess(ctx, p, projectId, 'project.read');
  ctx.store.must<Project>('projects', projectId);
  const now = ctx.store.now(),
    fromMs = since === undefined ? now - 7 * 24 * 60 * 60 * 1000 : Date.parse(since);
  const sessions = new Map(
    ctx.store
      .list<Session>('sessions')
      .filter((session) => session.project_id === projectId && session.workspace_id)
      .map((session) => [session.id, { session, events: [] as Event[] }]),
  );
  const sessionOf = new Map<string, string>();
  for (const { session } of sessions.values()) {
    sessionOf.set(session.id, session.id);
    sessionOf.set(session.workspace_id!, session.id);
  }
  for (const turn of ctx.store.list<SessionTurn>('session_turns'))
    if (sessions.has(turn.session_id)) sessionOf.set(turn.id, turn.session_id);
  for (let after = 0; ;) {
    const events = ctx.store.events(after, projectId, 256);
    if (events.length === 0) break;
    for (const event of events) {
      const sessionId = event.kind.startsWith('approval.')
        ? (event.payload as Approval).session_id
        : sessionOf.get(event.aggregate_id);
      if (sessionId) sessions.get(sessionId)?.events.push(event);
    }
    after = events[events.length - 1]!.sequence;
  }
  for (const entry of sessions.values())
    entry.events.sort((a, b) => a.created_at - b.created_at || a.sequence - b.sequence);
  const lanes = [...sessions.values()]
    .filter(({ events }) => events.length)
    .sort(
      (a, b) =>
        a.events[0]!.created_at - b.events[0]!.created_at ||
        a.events[0]!.sequence - b.events[0]!.sequence,
    )
    .flatMap(({ session, events }): ProjectTimeline['sessions'] => {
      let provisioning: NonNullable<Workspace['provisioning']>['state'] | undefined,
        merging = false,
        ready = false,
        sessionState: Session['state'] = 'open',
        outcome: Session['outcome'];
      const turns = new Set<string>(),
        started = new Set<string>(),
        pending = new Set<string>(),
        intervals: ProjectTimeline['sessions'][number]['intervals'] = [];
      // The user's own folder is never provisioned, so it is ready from the start.
      if (ctx.store.get<Workspace>('workspaces', session.workspace_id!)?.kind === 'in_place')
        provisioning = 'ready';
      for (const event of events) {
        if (event.kind === 'workspace.registered')
          provisioning = (event.payload as Workspace).provisioning?.state ?? provisioning;
        else if (event.kind === 'workspace.provisioning')
          provisioning = (event.payload as NonNullable<Workspace['provisioning']>).state;
        else if (event.kind === 'workspace.ready') provisioning = 'ready';
        else if (event.kind === 'session.opened') sessionState = (event.payload as Session).state;
        else if (event.kind === 'turn.queued' || event.kind === 'turn.running') {
          turns.add(event.aggregate_id);
          if (event.kind === 'turn.running') started.add(event.aggregate_id);
          ready = false;
          sessionState = 'running';
          merging = false;
        } else if (
          TURN_ENDS.includes(event.kind) ||
          // A steer delivered into the running turn, or refused, gets no turn end event.
          (event.kind === 'session.turn.delivery' &&
            !started.has(event.aggregate_id) &&
            ['delivered', 'failed'].includes((event.payload as { delivery: string }).delivery))
        ) {
          turns.delete(event.aggregate_id);
          if (event.kind === 'turn.completed') ready = true;
          if (sessionState === 'running' && turns.size === 0) sessionState = 'open';
        } else if (event.kind.startsWith('approval.')) {
          if ((event.payload as Approval).state === 'pending') pending.add(event.aggregate_id);
          else pending.delete(event.aggregate_id);
        } else if (event.kind === 'session.merge_started') merging = true;
        else if (event.kind === 'session.merge_blocked' || event.kind === 'session.merge_cancelled')
          merging = false;
        // A conductor's landing leaves its session open for its next work; older rows marked it direct.
        else if (event.kind === 'session.merged')
          if (session.conductor || (event.payload as { direct?: boolean }).direct)
            merging = ready = false;
          else outcome = 'merged';
        else if (event.kind === 'session.discarded') outcome = 'discarded';
        else if (event.kind === 'session.closed') sessionState = 'closed';
        else if (event.kind === 'session.reconciling' || event.kind === 'session.resume_failed')
          sessionState = 'reconciling';
        else if (event.kind === 'session.recovered' || event.kind === 'session.resumed')
          sessionState = 'open';
        const state =
          outcome ??
          (merging
            ? 'merging'
            : provisioning === 'failed' || provisioning === 'cancelled' || sessionState === 'closed'
              ? 'failed'
              : pending.size
                ? 'waiting'
                : [...turns].some((id) => started.has(id))
                  ? 'running'
                  : turns.size
                    ? 'queued'
                    : provisioning !== 'ready'
                      ? 'starting'
                      : sessionState === 'running'
                        ? 'running'
                        : ready
                          ? 'ready'
                          : 'idle');
        const at = new Date(event.created_at).toISOString(),
          last = intervals.at(-1);
        if (last?.state !== state) {
          if (last) last.to = at;
          intervals.push({ state, from: at, to: null });
        }
        // A failed session can still be discarded.
        if (state === 'merged' || state === 'discarded') {
          intervals.at(-1)!.to = at;
          break;
        }
      }
      // A lane quiet in the window still shows while it has work or awaits review.
      const open = intervals.at(-1);
      if (
        !events.some((event) => event.created_at >= fromMs) &&
        !(
          open?.to === null &&
          ['starting', 'queued', 'running', 'waiting', 'ready', 'merging'].includes(open.state)
        )
      )
        return [];
      return [
        {
          session_id: session.id,
          title: session.title ?? '',
          runtime: session.runtime,
          intervals: intervals.flatMap((interval) => {
            const start = Date.parse(interval.from),
              end = interval.to === null ? null : Date.parse(interval.to);
            if (end !== null && (end < fromMs || (end === fromMs && start < fromMs))) return [];
            return [{ ...interval, from: new Date(Math.max(start, fromMs)).toISOString() }];
          }),
        },
      ];
    });
  return { from: new Date(fromMs).toISOString(), to: new Date(now).toISOString(), sessions: lanes };
}

/** Reads merge facts without running gates, queuing a merge or updating either repository. */
export async function sessionPreflight(
  ctx: ControlContext,
  p: Principal,
  sessionId: string,
): Promise<SessionPreflight> {
  const started = ctx.store.must<Session>('sessions', sessionId);
  projectAccess(ctx, p, started.project_id, 'project.read');
  requireThat(started.workspace_id, 'invalid_state', 'Session has no worktree');
  refuseAdopted(ctx, started, NO_MERGE_GATE);
  const workspace = ctx.store.must<Workspace>('workspaces', started.workspace_id),
    source = workspace.source ?? workspace.path,
    base = sessionBase(started, workspace);
  const approvals = ctx.store
    .list<Approval>('approvals')
    .filter((approval) => approval.session_id === sessionId);
  // A read from before the session's last activity may not show the commit that activity made.
  const activity = sessionActivity(ctx, started.project_id, approvals).get(sessionId)?.at ?? 0;
  if (started.in_place) await observeFolder(ctx, started, 'read');
  const [worktree, sourceStatus] = await Promise.all([
    readMergeWorktree(ctx, started, workspace, activity),
    readStatus(source, SOURCE_STATUS, workspace.id, activity),
  ]);
  requireThat(worktree, 'workspace_read_failed', 'Worktree status could not be read');
  const sourceState = sourceStateOf(sourceStatus);
  requireThat(sourceState, 'workspace_read_failed', 'Source repository status could not be read');
  const { branch: targetBranch, clean: sourceClean } = sourceState;
  // The merge commits these files first, so the commit it merges and gates is not made yet.
  const owned = started.in_place ? folderWork(ctx, started.id) : undefined;
  const committing =
    !worktree.clean &&
    commitsOnLand(ctx, started) &&
    (!owned || worktree.dirtyPaths.some((name) => owned.paths.has(name)));
  const ranges = worktree.folderRanges ?? [{ from_sha: base!, to_sha: worktree.head }];
  const [history, edited, untracked, merge] = await Promise.all([
    Promise.all(
      ranges.map(async (range) => {
        const [count, files] = await Promise.all([
          runGit(
            workspace.path,
            [
              'rev-list',
              '--count',
              ...(owned && !range.include_merged ? ['--first-parent'] : []),
              `${range.from_sha}..${range.to_sha}`,
            ],
            undefined,
            true,
          ),
          runGit(
            workspace.path,
            ['diff', '--name-only', '-z', range.from_sha, range.to_sha],
            undefined,
            true,
          ),
        ]);
        return { count, files };
      }),
    ),
    committing && !owned
      ? runGit(workspace.path, ['diff', '--name-only', '-z', 'HEAD', '--'], undefined, true)
      : undefined,
    committing && !owned
      ? globalExcludes().then((excludes) =>
          runGit(workspace.path, [...excludes, ...UNTRACKED], undefined, true),
        )
      : undefined,
    // A session in the project folder lands on the branch it works on, so nothing can conflict.
    targetBranch !== null && !started.in_place && !committing
      ? mergePreview(source, `refs/heads/${targetBranch}`, worktree.head)
      : undefined,
  ]);
  requireThat(
    [...history.flatMap((row) => [row.count, row.files]), edited, untracked].every(
      (read) => !read || read.exit_code === 0,
    ),
    'workspace_read_failed',
    'Worktree changes could not be read',
  );
  // The session may have moved while Git ran.
  const session = ctx.store.must<Session>('sessions', sessionId),
    commands = gateCommands(
      ctx,
      ctx.store.must<Project>('projects', session.project_id),
      workspace,
      session,
    ),
    checked = ctx.store
      .kindEvents(session.project_id, ['session.gate_checked'])
      .findLast((event) => event.aggregate_id === session.id),
    payload = checked?.payload as
      | {
          commit: string;
          check_spec_hash: string;
          results: NonNullable<LandingItem['gate_results']>;
        }
      | undefined;
  let conflicts: SessionPreflight['conflicts'] = { state: started.in_place ? 'none' : 'unknown' };
  if (merge && merge.exit_code !== 129) {
    requireThat(
      merge.exit_code === 0 || merge.exit_code === 1,
      'workspace_read_failed',
      'Merge conflicts could not be read',
    );
    const paths = merge.stdout.toString().split('\0\0')[0]!.split('\0').slice(1, 51);
    conflicts = merge.exit_code === 0 ? { state: 'none' } : { state: 'conflicts', files: paths };
  }
  const openComments = ctx.store
    .list<SessionComment>('session_comments')
    .filter((comment) => comment.session_id === session.id && comment.state === 'open').length;
  const blockedReason = mergeBlockedReason(ctx, session, {
    worktree: () => worktree,
    source: () => sourceState,
  });
  return {
    target_branch: targetBranch,
    source_root: source,
    commit_count: history.reduce((sum, row) => sum + Number(row.count.stdout.toString()), 0),
    files_changed: new Set([
      ...[...history.map((row) => row.files), edited, untracked].flatMap((read) =>
        read ? nulList(read.stdout) : [],
      ),
      ...(committing && owned ? worktree.dirtyPaths.filter((path) => owned.paths.has(path)) : []),
    ]).size,
    worktree_clean: worktree.clean,
    source_clean: sourceClean,
    conflicts,
    gate: {
      configured_total: commands?.length ?? 0,
      last: !payload
        ? 'none'
        : committing ||
            payload.commit !== worktree.head ||
            payload.check_spec_hash !== hash(commands)
          ? 'stale'
          : payload.results.some(gateFailed)
            ? 'failed'
            : 'passed',
    },
    ...(openComments ? { open_comments: openComments } : {}),
    can_merge: blockedReason === undefined,
    ...(blockedReason
      ? {
          blocked_reason: blockedReason.code,
          ...(blockedReason.code === 'shared_paths' && { blocked_message: blockedReason.message }),
        }
      : {}),
  };
}

/** Tool call counts in 5-minute buckets of the last hour for the session. */
export function sessionToolActivity(
  ctx: ControlContext,
  p: Principal,
  sessionId: string,
): ProtocolSessionActivity {
  const session = ctx.store.must<Session>('sessions', sessionId);
  projectAccess(ctx, p, session.project_id, 'project.read');
  const now = ctx.store.now();
  const fromMs = now - 12 * 300_000;
  const tools_completed = new Array(12).fill(0);
  // agentEvent records agent.* events under the session.
  for (const event of ctx.store.kindEvents(session.project_id, ['agent.tool.completed'])) {
    if (event.aggregate_id !== sessionId) continue;
    if (event.created_at < fromMs || event.created_at > now) continue;
    const index = Math.min(11, Math.floor((event.created_at - fromMs) / 300_000));
    tools_completed[index]++;
  }
  return {
    bucket_ms: 300000,
    from: new Date(fromMs).toISOString(),
    tools_completed,
  };
}

const FILE_LIST_MS = 5000;

/** The last file listing of each searched folder, by path, with the HEAD and index it was read at. */
const fileLists = new Map<string, { key: string; at: number; files: Promise<string[]> }>();

/** The folder's tracked and unignored files; untracked files show FILE_LIST_MS late at most. */
async function listedFiles(cwd: string): Promise<string[]> {
  // An unborn HEAD still prints the index path, then HEAD itself.
  const [index, head] = (
    await runGit(cwd, ['rev-parse', '--git-path', 'index', 'HEAD'], undefined, true)
  ).stdout
    .toString()
    .split('\n');
  const indexed = await stat(path.resolve(cwd, index!)).then(
    (file) => file.mtimeMs,
    () => 0,
  );
  const key = `${head}\0${indexed}`,
    now = Date.now();
  for (const [folder, list] of fileLists)
    if (now - list.at >= FILE_LIST_MS) fileLists.delete(folder);
  const cached = fileLists.get(cwd);
  if (cached?.key === key) return cached.files;
  const files = runGit(
    cwd,
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    undefined,
    true,
  ).then((listed) => {
    requireThat(listed.exit_code === 0, 'workspace_read_failed', 'Files could not be listed');
    return [...new Set(nulList(listed.stdout))];
  });
  fileLists.set(cwd, { key, at: now, files });
  // A failed listing is not kept.
  files.catch(() => fileLists.get(cwd)?.files === files && fileLists.delete(cwd));
  return files;
}

/**
 * Tracked and unignored files of the session's worktree, or of the project's first folder, that
 * match q: file name matches first, then path matches, then paths holding q's characters in order.
 */
export async function filesSearch(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
  sessionId: string | undefined,
  q: string,
): Promise<string[]> {
  ownWorkspaceOnly(ctx, p, projectId, sessionId);
  let cwd = ctx.store.must<Project>('projects', projectId).roots[0]!;
  if (sessionId) {
    const session = ctx.store.must<Session>('sessions', sessionId);
    requireThat(
      session.project_id === projectId,
      'permission_denied',
      'Session belongs to another project',
    );
    if (session.workspace_id)
      cwd = ctx.store.must<Workspace>('workspaces', session.workspace_id).path;
  }
  const files = await listedFiles(cwd);
  const needle = q.toLowerCase();
  if (!needle) return files.slice(0, 50);
  const rank = (file: string): number => {
    const lower = file.toLowerCase();
    if (path.posix.basename(lower).includes(needle)) return 0;
    if (lower.includes(needle)) return 1;
    const wanted = [...needle];
    let next = 0;
    for (const character of lower) if (character === wanted[next]) next++;
    return next === wanted.length ? 2 : 3;
  };
  return files
    .map((file) => ({ file, rank: rank(file) }))
    .filter((match) => match.rank < 3)
    .sort((a, b) => a.rank - b.rank || a.file.length - b.file.length)
    .slice(0, 50)
    .map((match) => match.file);
}
