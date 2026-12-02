import {
  id,
  requireThat,
  type Principal,
  type Project,
  type AgentEvent,
  type Session,
  type SessionTurn,
  type Workspace,
} from '@pantheon/domain';
import { inputSchemas, type Command, type SessionCreatePreview } from '@pantheon/protocol';
import {
  gitFolderAsync,
  insert,
  projectAccess,
  revision,
  sessionAdapter,
  type ControlContext,
  type Handler,
} from './context.js';
import { admitWriterChoice } from './admission.js';
import { CHECKPOINTS, checkpointRef, forkCheckpoint } from './checkpoint.js';
import { buildHandoff } from './handoff.js';
import { runGit, type GitResult } from './git.js';
import { projectSetupSkill } from './project-setup-skill.js';
import { workspaceReady } from './provisioning.js';
import { personalAgentFolder, queuedTurn } from './session.js';
import { backendProfile, homeRuntime, readUserConfig, sessionDefaults } from './user-config.js';
import { registerInPlaceWorkspace, registerWorkspace } from './workspace.js';
import { assignResident, setResidentInstructions } from './resident.js';
import { saveRoutine } from './routines.js';
import {
  checkPermissionMode,
  folderWriter,
  sessionModel,
  ultracodeSession,
} from './workbench-session-common.js';
import { referencedSession, turnExtras } from './workbench-turn-spec.js';
import { mergeRequest, prepareGateRun, prepareRequestedMerge } from './workbench-merge.js';

type SessionStartInput = {
  project_id: string;
  workspace?: 'worktree' | 'in_place' | 'auto';
  from?: { branch: string } | { session_id: string };
};

/**
 * The git runs that read a session's start point: one in the project root, or with a start in
 * another session's worktree, the root's branch and that worktree's HEAD.
 */
function sessionStartRuns(ctx: ControlContext, input: SessionStartInput): [string, string[]][] {
  const project = ctx.store.must<Project>('projects', input.project_id),
    root = project.roots[0]!;
  if (input.from && 'session_id' in input.from) {
    const source = ctx.store.must<Session>('sessions', input.from.session_id);
    requireThat(
      source.project_id === project.id,
      'invalid_input',
      'Source session belongs to another project',
    );
    const workspace = source.workspace_id
      ? ctx.store.must<Workspace>('workspaces', source.workspace_id)
      : undefined;
    requireThat(
      workspace?.kind === 'linked_worktree' && workspaceReady(workspace),
      'invalid_input',
      'Source session has no ready worktree',
    );
    return [
      [root, ['symbolic-ref', '--quiet', 'HEAD']],
      [workspace.path, ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}']],
    ];
  }
  const start = input.from ? `refs/heads/${input.from.branch}` : 'HEAD';
  // Prints the commit, then the checked-out branch or HEAD when detached; `--` keeps the start a revision.
  return [[root, ['rev-parse', `${start}^{commit}`, '--symbolic-full-name', 'HEAD', '--']]];
}

function sessionStartOf(
  input: SessionStartInput,
  results: GitResult[],
): SessionCreatePreview & { source_branch?: string } {
  const [branch, head] = results.length === 2 ? results : [undefined, results[0]!];
  requireThat(head!.exit_code === 0, 'invalid_input', 'Session start point could not be read');
  const [baseSha, symbolic] = head!.stdout.toString().trim().split('\n') as [string, string?];
  const branchRef = branch
    ? branch.exit_code === 0
      ? branch.stdout.toString().trim()
      : undefined
    : symbolic === 'HEAD'
      ? undefined
      : symbolic;
  let baseRef = branchRef ?? 'HEAD';
  if (branch) baseRef = baseSha;
  else if (input.from && 'branch' in input.from) baseRef = `refs/heads/${input.from.branch}`;
  return {
    branch:
      input.workspace === 'in_place' ? (branchRef?.slice('refs/heads/'.length) ?? null) : null,
    base_sha: baseSha,
    base_ref: baseRef,
    ...(branchRef ? { source_branch: branchRef.slice('refs/heads/'.length) } : {}),
  };
}

/** The git answers opening a worktree session takes, read before its transaction. */
type SessionOpening = {
  /** Whether the project's first root is itself the top level of a git checkout. */
  git: boolean;
  /** The runs of sessionStartRuns; a fork reads none. */
  start?: GitResult[];
};

/** Reads what openWorktreeSession takes from git; refuses at once a start the store refuses. */
export function readSessionOpening(
  ctx: ControlContext,
  input: SessionStartInput,
): Promise<SessionOpening> {
  const root = ctx.store.must<Project>('projects', input.project_id).roots[0]!;
  const runs = sessionStartRuns(ctx, input);
  // A folder that is not a checkout has no start point to read; ticks may ask again every 50 ms.
  return gitFolderAsync(root).then(async (git) =>
    git
      ? {
          git,
          start: await Promise.all(runs.map(([cwd, args]) => runGit(cwd, args, undefined, true))),
        }
      : { git },
  );
}

/** The start point read before the transaction, once the store has checked its source again. */
function checkedStart(
  ctx: ControlContext,
  input: SessionStartInput,
  results: GitResult[] | undefined,
) {
  sessionStartRuns(ctx, input);
  // A folder that is not a checkout reads no start point.
  requireThat(results, 'invalid_input', 'Session start point could not be read');
  return sessionStartOf(input, results);
}

function worktreeSessionChoice(
  ctx: ControlContext,
  input: ReturnType<(typeof inputSchemas)['session.create']['parse']>,
  fork = false,
) {
  const project = ctx.store.must<Project>('projects', input.project_id),
    settings = sessionDefaults(ctx, project);
  // Without a model, a session on the project's default runtime starts on its default model and effort.
  const defaults =
    input.model === undefined &&
    (input.runtime === undefined || input.runtime === settings?.runtime)
      ? settings
      : undefined;
  const model = input.model ?? (fork ? undefined : defaults?.model),
    effort = input.effort ?? (fork ? undefined : defaults?.effort);
  const runtimeName =
    input.runtime ??
    defaults?.runtime ??
    (input.model === undefined
      ? undefined
      : homeRuntime(input.model, readUserConfig(ctx.userConfigDir).model_families));
  requireThat(runtimeName, 'invalid_input', 'Give a runtime, or a model whose family names one');
  return admitWriterChoice(ctx, { runtime: runtimeName, model, effort }, settings?.fallbacks?.lead);
}

export function prepareSessionModels(
  ctx: ControlContext,
  principal: Principal,
  command: Command,
): Promise<void> | undefined {
  let projectId: string;
  let runtime: string;
  if (command.type === 'session.create') {
    const input = command.input as ReturnType<(typeof inputSchemas)['session.create']['parse']>;
    if (!input.fast) return;
    projectId = input.project_id;
    projectAccess(ctx, principal, projectId, command.type);
    const choice = worktreeSessionChoice(ctx, input);
    runtime = choice.runtime;
  } else if (
    command.type === 'session.setFastMode' ||
    command.type === 'session.setModel' ||
    command.type === 'session.setBackend'
  ) {
    const input = command.input as { session_id: string };
    const session = ctx.store.must<Session>('sessions', input.session_id);
    if (
      command.type === 'session.setFastMode'
        ? !(command.input as { fast: boolean }).fast
        : !session.fast
    )
      return;
    projectId = session.project_id;
    runtime = session.runtime;
    projectAccess(ctx, principal, projectId, command.type);
  } else return;
  const adapter = ctx.adapters.get(runtime);
  requireThat(adapter?.models, 'unsupported_capability', 'Runtime does not list its models');
  const project = ctx.store.must<Project>('projects', projectId);
  return adapter.models(project.roots[0] ?? personalAgentFolder(ctx)).then((models) => {
    ctx.runtimeModels.set(`${projectId}:${runtime}`, models);
  });
}

/** The text cut to 40 UTF-16 units, a cut one ending in "…" and never inside a surrogate pair. */
function derivedTitle(text: string): string {
  if (text.length <= 40) return text;
  const end = /[\uD800-\uDBFF]/.test(text[38]!) ? 38 : 39;
  return `${text.slice(0, end)}…`;
}

/** openWorktreeSession's checks in the store alone. */
export function checkWorktreeSession(
  ctx: ControlContext,
  input: ReturnType<(typeof inputSchemas)['session.create']['parse']>,
  forkSource?: Session,
  principal: Pick<Principal, 'role' | 'session_id'> = { role: 'user' },
) {
  requireThat(
    input.workspace === 'in_place' || ctx.workspaceRoot !== undefined,
    'invalid_workspace',
    'A managed workspace root is required for worktree sessions',
  );
  const project = ctx.store.must<Project>('projects', input.project_id);
  const { runtime: runtimeName, model, effort } = worktreeSessionChoice(ctx, input, !!forkSource);
  checkPermissionMode(runtimeName, input.permission_mode, principal);
  if (input.fast) {
    requireThat(
      principal.role === 'user' && !principal.session_id,
      'unsupported_capability',
      'Only user can select fast mode',
    );
    requireThat(
      sessionModel(ctx, { project_id: project.id, runtime: runtimeName, requested_model: model })
        ?.fast,
      'unsupported_capability',
      'Model has no fast mode',
    );
  }
  requireThat(
    !input.ultracode ||
      (ultracodeSession({ runtime: runtimeName }) &&
        principal.role === 'user' &&
        !principal.session_id),
    'unsupported_capability',
    'Only the user can turn on ultracode, in a Claude session',
  );
  if (input.backend !== undefined) backendProfile(ctx, runtimeName, input.backend);
  const deviceId = input.device_id ?? forkSource?.device_id ?? 'local';
  // The user folder has no checkpoint to push to a device.
  requireThat(
    input.workspace !== 'in_place' || deviceId === 'local',
    'invalid_input',
    'A session in the project folder runs on this machine',
  );
  if (deviceId !== 'local') {
    requireThat(
      Object.hasOwn(readUserConfig(ctx.userConfigDir).devices ?? {}, deviceId),
      'invalid_input',
      `Unknown device ${deviceId}`,
    );
    const device = ctx.devices?.get(deviceId);
    requireThat(
      device?.online,
      'invalid_input',
      `Device ${deviceId} is offline: ${device?.error ?? 'not probed yet'}`,
    );
    requireThat(
      device.runtimes[runtimeName] && device.home,
      'invalid_input',
      `The last probe of device ${deviceId} found no ${runtimeName} runtime or no home directory`,
    );
    requireThat(
      input.backend === undefined,
      'invalid_input',
      `A session on device ${deviceId} cannot use a backend, whose key would reach the device command line`,
    );
  }
  return { project, runtimeName, model, effort, deviceId };
}

/** Opens a session in a new worktree of the project's first root and queues its first turn. */
export function openWorktreeSession(
  ctx: ControlContext,
  input: ReturnType<(typeof inputSchemas)['session.create']['parse']>,
  cause: string,
  opening: SessionOpening,
  fork?: {
    source: Session;
    workspace: Workspace;
    /** The fork's checkpoint ref, written already under the ids the workspace and session get. */
    ref: string;
    workspace_id: string;
    session_id: string;
    before_turn_id?: string;
    before_span_id?: string;
    native_fork?: Session['native_fork'];
  },
  principal: Pick<Principal, 'role' | 'session_id'> = { role: 'user' },
  /** The title the worktree folder is named after, in place of the first message. */
  name?: string,
  worktreeReason?: Session['worktree_reason'],
): Session {
  const { project, runtimeName, model, effort, deviceId } = checkWorktreeSession(
    ctx,
    input,
    fork?.source,
    principal,
  );
  // A fork starts from its checkpoint and keeps the source's branch, so it reads no start point.
  const start =
    input.workspace === 'in_place' || fork ? undefined : checkedStart(ctx, input, opening.start);
  // The project folder's HEAD, which a session the user opens there counts its changes from.
  const folderHead =
    input.workspace === 'in_place' && opening.start?.[0]?.exit_code === 0
      ? opening.start[0].stdout.toString().split('\n')[0]!.trim()
      : undefined;
  const registered =
    input.workspace === 'in_place'
      ? registerInPlaceWorkspace(ctx, { project_id: project.id, cwd: project.roots[0]! }, cause)
      : registerWorkspace(
          ctx,
          {
            project_id: project.id,
            kind: 'linked_worktree',
            source: fork ? fork.workspace.source! : project.roots[0]!,
            base_ref: fork ? `${fork.ref}^` : input.from ? start!.base_sha : start!.base_ref,
            name: name ?? input.input.split('\n').find((line) => line.trim() !== ''),
            ...(fork ? { id: fork.workspace_id } : {}),
          },
          cause,
          opening.git,
        );
  let workspace = start?.source_branch
    ? ctx.store.update(
        'workspaces',
        { ...registered, source_branch: start.source_branch },
        registered.revision,
      )
    : registered;
  const sessionId = fork?.session_id ?? id();
  if (fork)
    workspace = ctx.store.update(
      'workspaces',
      {
        ...workspace,
        source_branch: fork.workspace.source_branch,
        base_sha: fork.workspace.base_sha,
        provisioning: { ...workspace.provisioning!, checkpoint: fork.ref },
      },
      workspace.revision,
    );
  const session = insert<Session>(
    ctx,
    'sessions',
    {
      ...(fork
        ? {
            forked_from: {
              session_id: fork.source.id,
              ...(fork.before_turn_id ? { before_turn_id: fork.before_turn_id } : {}),
              ...(fork.before_span_id ? { before_span_id: fork.before_span_id } : {}),
            },
          }
        : {}),
      ...(fork?.native_fork
        ? { native_fork: fork.native_fork, native_state_dir: fork.source.native_state_dir }
        : {}),
      project_id: project.id,
      runtime: runtimeName,
      ...(input.backend !== undefined ? { backend_id: input.backend } : {}),
      requested_model: model,
      requested_effort: effort,
      device_id: deviceId,
      remote_pull: { status: 'not_needed', changed_at: new Date(ctx.store.now()).toISOString() },
      id: sessionId,
      revision: 1,
      state: 'running',
      turn_count: 1,
      workspace_id: workspace.id,
      ...(input.workspace === 'in_place'
        ? { in_place: folderHead ? { base_sha: folderHead } : {} }
        : {}),
      ...(worktreeReason ? { worktree_reason: worktreeReason } : {}),
      permission_mode: input.permission_mode,
      ...(input.fast ? { fast: true as const } : {}),
      ...(input.ultracode ? { ultracode: true as const } : {}),
      ...(input.purpose === 'project_setup' ? { project_setup: true as const } : {}),
      ...(input.purpose === 'conductor' ? { conductor: true as const } : {}),
      title: derivedTitle(
        (input.input.split('\n').find((line) => line.trim() !== '') ?? '').trim(),
      ),
    },
    'session.opened',
    project.id,
    cause,
  );
  const extras = turnExtras(ctx, session, input);
  const turn = queuedTurn(session, input.input, 'send', {
    ...extras,
    // The guide goes ahead of the user's words but stays out of the thread.
    ...(input.purpose === 'project_setup'
      ? {
          reference_context: [projectSetupSkill, extras.reference_context]
            .filter((part) => part !== undefined)
            .join('\n\n'),
        }
      : {}),
    ...(fork && !fork.native_fork
      ? { handoff: buildHandoff(ctx, fork.source, fork.before_turn_id) }
      : {}),
  });
  // A worktree still being prepared queues this turn when it becomes ready.
  if (workspaceReady(workspace)) ctx.store.enqueue('session.turn', { turn_id: turn.id });
  insert(ctx, 'session_turns', turn, 'turn.queued', project.id, cause);
  ctx.store.event('session.turn.delivery', turn, turn.project_id, { delivery: 'pending' }, cause);
  return session;
}

/** session.fork's checks before git. */
function forkRequest(ctx: ControlContext, p: Principal, c: Command) {
  requireThat(p.role === 'user', 'permission_denied', 'Only user can fork a session');
  const input = inputSchemas['session.fork'].parse(c.input),
    source = ctx.store.must<Session>('sessions', input.session_id);
  projectAccess(ctx, p, source.project_id, c.type);
  revision(ctx, c);
  const workspace = source.workspace_id
    ? ctx.store.must<Workspace>('workspaces', source.workspace_id)
    : undefined;
  requireThat(
    workspace?.kind === 'linked_worktree',
    'invalid_state',
    'Only a git worktree session can be forked',
  );
  let native_fork: Session['native_fork'];
  if (input.before_span_id) {
    requireThat(
      (input.runtime ?? source.runtime) === source.runtime &&
        sessionAdapter(ctx, source)?.report.capabilities.fork_within_turn?.status === 'supported',
      'unsupported_capability',
      `${source.runtime} does not support forks within a turn`,
    );
    const boundary = ctx.store
      .kindEvents(source.project_id, ['agent.tool.started'])
      .filter((event) => event.aggregate_id === source.id)
      .map((event) => event.payload as AgentEvent)
      .find(
        (event) => event.kind === 'tool.started' && event.tool_call_id === input.before_span_id,
      );
    const span = ctx.trace
      ?.lanes(source.project_id)
      .find(({ lane }) => lane.session_id === source.id)
      ?.spans.find((span) => span.id === input.before_span_id);
    requireThat(boundary || span, 'invalid_input', 'Span does not belong to this session');
    const after = span?.native_history_before ?? boundary?.native_history_before;
    requireThat(
      source.native_id && after,
      'unsupported_capability',
      'Span has no native history fork point',
    );
    native_fork = { session_id: source.native_id, after };
  }
  return { input, source, workspace, native_fork };
}

type ForkRequest = ReturnType<typeof forkRequest>;

/** Whether the fork's start point is one of the source's checkpoints, which git lists. */
const forkFromCheckpoint = ({ input, source }: ForkRequest) =>
  input.before_turn_id !== undefined || (source.state === 'running' && !input.before_span_id);

/** The commit of each of the source session's checkpoints by ref, in one read. */
async function checkpointCommits({ source, workspace }: ForkRequest) {
  const listed = await runGit(
    workspace.path,
    [
      'for-each-ref',
      '--format=%(refname) %(objectname)',
      `${CHECKPOINTS}/${workspace.id}/${source.id}/`,
    ],
    undefined,
    true,
  );
  return new Map(
    listed.stdout
      .toString()
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(' ') as [string, string]),
  );
}

/**
 * The checkpoint commit the fork starts from, undefined for the current files, and the source turn
 * it forks before; refs holds the source's checkpoint commits by ref.
 */
function forkPoint(
  ctx: ControlContext,
  { input, source, workspace }: ForkRequest,
  refs: Map<string, string>,
): { checkpoint?: string; before_turn_id?: string } {
  let checkpoint: string | undefined;
  let beforeTurnId = input.before_turn_id;
  if (input.before_turn_id) {
    const turn = ctx.store.get<SessionTurn>('session_turns', input.before_turn_id);
    const found =
      turn?.session_id === source.id
        ? refs.get(checkpointRef(workspace, source.id, turn.id))
        : undefined;
    requireThat(found, 'invalid_state', 'Turn has no checkpoint');
    checkpoint = found;
  } else if (source.state === 'running' && !input.before_span_id) {
    // The end of the last completed turn is the checkpoint the next turn took before it ran.
    const turns = ctx.store
      .list<SessionTurn>('session_turns')
      .filter((turn) => turn.session_id === source.id && turn.kind === 'send');
    const at = turns.findLastIndex((turn) => turn.state === 'completed' && !turn.rolled_back);
    requireThat(
      at !== -1,
      'invalid_state',
      'Source session has no completed turn to fork from yet',
    );
    const later = turns.slice(at + 1);
    beforeTurnId = later[0]?.id;
    // Without a later checkpoint no turn has run since, so the current files are that end.
    const uncaptured = new Set(
      ctx.store
        .kindEvents(source.project_id, ['session.checkpoint_failed'])
        .filter((event) => event.aggregate_id === source.id)
        .map((event) => (event.payload as { turn_id: string }).turn_id),
    );
    for (const turn of later) {
      const found = refs.get(checkpointRef(workspace, source.id, turn.id));
      // A turn that ran without its checkpoint has changed the current files already.
      requireThat(
        found !== undefined || !uncaptured.has(turn.id),
        'invalid_state',
        'A later turn of the source session has no checkpoint; fork from an earlier turn',
      );
      if (found === undefined) continue;
      checkpoint = found;
      break;
    }
  } else {
    requireThat(
      source.state === 'open' &&
        !source.stop_pending &&
        !source.rollback_pending &&
        source.merge?.state !== 'running',
      'invalid_state',
      'Source session must be idle to fork its current files',
    );
  }
  return { checkpoint, before_turn_id: beforeTurnId };
}

/**
 * Lists the source's checkpoints and freezes the fork's files under its ref outside the
 * transaction, under the ids the fork's workspace and session then get.
 */
function prepareFork(ctx: ControlContext, p: Principal, c: Command): Promise<Handler> {
  const request = forkRequest(ctx, p, c);
  const listed = forkFromCheckpoint(request);
  // The current files need no checkpoint list, so their fork is refused at once.
  if (!listed) forkPoint(ctx, request, new Map());
  const ids = { workspace_id: id(), session_id: id() };
  const ref = checkpointRef({ id: ids.workspace_id }, ids.session_id, 'fork');
  return (async () => {
    const refs = listed ? await checkpointCommits(request) : new Map<string, string>();
    const git = await gitFolderAsync(request.workspace.source!);
    const point = forkPoint(ctx, request, refs);
    await forkCheckpoint(request.workspace, ref, point.checkpoint);
    return (ctx: ControlContext, p: Principal, c: Command) => {
      ctx.rollback?.push(() => {
        const removal: Promise<void> = runGit(
          request.workspace.path,
          ['update-ref', '-d', ref],
          undefined,
          true,
        )
          .then(() => undefined)
          .finally(() => ctx.completions.delete(removal));
        ctx.completions.add(removal);
      });
      const current = forkRequest(ctx, p, c);
      const again = forkPoint(ctx, current, refs);
      requireThat(
        again.checkpoint === point.checkpoint && again.before_turn_id === point.before_turn_id,
        'conflict',
        'The source session moved while its files were frozen; fork it again',
      );
      return forkSession(ctx, c, current, again.before_turn_id, { ref, ...ids }, git);
    };
  })();
}

function forkSession(
  ctx: ControlContext,
  c: Command,
  { input, source, workspace, native_fork }: ForkRequest,
  beforeTurnId: string | undefined,
  frozen: { ref: string; workspace_id: string; session_id: string },
  git: boolean,
): Session {
  const moved = input.runtime !== undefined && input.runtime !== source.runtime;
  const session = openWorktreeSession(
    ctx,
    {
      project_id: source.project_id,
      runtime: input.runtime ?? source.runtime,
      backend: moved ? undefined : source.backend_id,
      // Another runtime starts on its own defaults; an elevated mode does not carry over.
      model: input.model ?? (moved ? undefined : source.requested_model),
      effort: input.effort ?? (moved ? undefined : source.requested_effort),
      permission_mode:
        moved && ['auto', 'full_access'].includes(source.permission_mode ?? '')
          ? 'ask'
          : (source.permission_mode ?? 'ask'),
      input: input.input,
      attachments: input.attachments,
      skills: input.skills,
      refs: input.refs,
    },
    c.command_id,
    { git },
    {
      source,
      workspace,
      ...frozen,
      before_turn_id: beforeTurnId,
      before_span_id: input.before_span_id,
      native_fork,
    },
  );
  ctx.store.event(
    'session.forked',
    session,
    session.project_id,
    {
      source_session_id: source.id,
      before_turn_id: beforeTurnId,
      ...(input.before_span_id ? { before_span_id: input.before_span_id } : {}),
    },
    c.command_id,
  );
  return session;
}

/** The session commands whose git runs before their transaction, through prepareSessionCommand. */
export const isPreparedSessionCommand = (type: string): boolean =>
  type === 'session.create' ||
  type === 'session.merge' ||
  type === 'session.fork' ||
  type === 'session.gates.run';

/**
 * Refuses at once what the store refuses, then reads or writes the command's git outside the
 * transaction; the returned handler checks again and records the command.
 */
export function prepareSessionCommand(
  ctx: ControlContext,
  p: Principal,
  c: Command,
): Promise<Handler> {
  if (c.type === 'session.create') return prepareCreate(ctx, p, c);
  if (c.type === 'session.merge')
    return prepareRequestedMerge(ctx, c, (ctx) => mergeRequest(ctx, p, c));
  return c.type === 'session.fork' ? prepareFork(ctx, p, c) : prepareGateRun(ctx, p, c);
}

function createInput(ctx: ControlContext, p: Principal, c: Command) {
  requireThat(p.role === 'user', 'permission_denied', 'Only user can create a session');
  const input = c.input as ReturnType<(typeof inputSchemas)['session.create']['parse']>;
  projectAccess(ctx, p, input.project_id, c.type);
  revision(ctx, c);
  return folderChoice(ctx, input);
}

/**
 * Where a session opened with workspace auto works: the project folder while no session writes
 * there, else a worktree that names the writer; a start point gets a worktree.
 */
function folderChoice(
  ctx: ControlContext,
  input: ReturnType<(typeof inputSchemas)['session.create']['parse']>,
): {
  input: ReturnType<(typeof inputSchemas)['session.create']['parse']>;
  reason?: Session['worktree_reason'];
} {
  if (input.workspace !== 'auto') return { input };
  if (input.from) return { input: { ...input, workspace: 'worktree' } };
  const holder = folderWriter(ctx, ctx.store.must<Project>('projects', input.project_id));
  return holder
    ? {
        input: { ...input, workspace: 'worktree' },
        reason: { holder_session_id: holder.id },
      }
    : { input: { ...input, workspace: 'in_place' } };
}

/** Refuses at once what the store refuses, then reads the start point; the handler checks again. */
function prepareCreate(ctx: ControlContext, p: Principal, c: Command): Promise<Handler> {
  const { input } = createInput(ctx, p, c);
  checkWorktreeSession(ctx, input, undefined, p);
  for (const ref of input.refs ?? [])
    if (ref.kind === 'session') referencedSession(ctx, input.project_id, ref.id);
  return readSessionOpening(ctx, input).then(
    (opening) => (ctx: ControlContext, p: Principal, c: Command) => {
      const { input, reason } = createInput(ctx, p, c);
      const session = openWorktreeSession(
        ctx,
        input,
        c.command_id,
        opening,
        undefined,
        p,
        undefined,
        reason,
      );
      if (input.resident) {
        const project = assignResident(
          ctx,
          ctx.store.must<Project>('projects', session.project_id),
          session.id,
          c.command_id,
        );
        if (input.resident.instructions !== undefined)
          setResidentInstructions(ctx, project, input.resident.instructions, c.command_id);
        for (const routine of input.resident.routines ?? [])
          saveRoutine(
            ctx,
            ctx.store.must<Project>('projects', session.project_id),
            routine,
            c.command_id,
          );
      }
      return session;
    },
  );
}
