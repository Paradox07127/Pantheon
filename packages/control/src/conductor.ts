import {
  DomainError,
  id,
  requireThat,
  type Approval,
  type BotCapability,
  type NeedsYouItem,
  type Principal,
  type Project,
  type ProjectPlan,
  type RuntimeChoice,
  type WorkflowPolicy,
  type Session,
  type SessionTurn,
  type SettingProposal,
  type Workspace,
} from '@pantheon/domain';
import {
  inputSchemas,
  prettifyError,
  SPAWNED_SESSION_LIMIT,
  type Command,
  type MainAgentToolGroup,
  type RuntimeStatus,
} from '@pantheon/protocol';
import { callerBot, directs, requireAnswerSource, requireBotCapability } from './bots.js';
import { projectChanges } from './changes.js';
import { globalExcludes } from './checkpoint.js';
import {
  projectAccess,
  revision,
  sessionWorkspaceKind,
  type ControlContext,
  type Handler,
  type Preparers,
} from './context.js';
import { nulList, runGit } from './git.js';
import { changedSinceBase } from './source-git.js';
import { runtime as admittedRuntime } from './admission.js';
import { delegableCommand } from './main-agent-command.js';
import { settleApproval } from './approvals.js';
import { gateCommands, inScope } from './landing.js';
import { sessionGoal } from './landing-diff.js';
import { executed, latestEvent } from './needs-you-item.js';
import { needsYou } from './needs-you.js';
import { addPlanItemSessions, requirePlanItemOpen } from './milestone-gate.js';
import { SETTING_PROPOSALS } from './needs-you-settings.js';
import {
  requireCrossReview,
  requireNoBlockingReview,
  requireNoRunningReviewer,
  sessionChanges,
  startSessionReview,
} from './review.js';
import { interruptSession, queueInput } from './session.js';
import { notifySession, takesNotice } from './session-wake.js';
import {
  checkWorktreeSession,
  openWorktreeSession,
  readSessionOpening,
} from './workbench-session-create.js';
import { prepareReadyMerge } from './workbench-merge.js';
import { stopWorktreeSession } from './workbench-session-stop.js';
import { worktreeStatusArgs } from './workbench-worktree-reads.js';
import { runtimeStatus } from './runtime-status.js';
import { sessionDefaults } from './user-config.js';
import { projectOverBudget, workflowPolicy } from './workflow-policy.js';

export const CONDUCTOR_INSTRUCTIONS =
  "Pantheon gives this session these tools. request_review: another vendor reviews your committed changes or those of a session you spawned; unavailable runtimes are refused with the available choices. The result comes back to you as a message. report_ready: committed changes go through the project's gate and land unless a review is still running, blocking findings remain, the latest finished review failed or ended incomplete, or an explicit fail verdict still needs a later full passing review. spawn_session: another vendor's session starts in a new worktree from your current commit, in permission mode ask or auto_edit; you hear when its turn ends. Give it plan_item, the id of the plan item it works on; it is refused while that item's milestone is locked, until every milestone before it is done. News of the sessions you spawned comes in batches while you are idle, at most 30 s after its first item; each item starts on a new line with its state in brackets: [completed], [failed], [input_required] when it waits for the user, [review], [landed] or [blocked]. News of sessions, reviews and landings reaches you only after your turn ends: once you have spawned sessions or requested reviews and have nothing else to do now, end your turn and wait; do not sleep or poll read_state to wait. Give it acceptance, what done means; its first message ends with the list, and request_review on it checks each item. Give it owns, the paths it may change; its first message names them, and read_state lists its changed files outside them. Give runtimes, two or three, to run the same task once on each. To keep the best result, review them, land one with report_ready and close the others with stop_session close. message_session: a message to a session you spawned, or a steer into its running turn; at most 2 a minute to one session. stop_session: interrupts the running turn of a session you spawned, or closes that session. read_state: this project's changes, checks, landing queue and items waiting for the user, and each session you spawned with its state and what it used. read_needs_you: the items waiting for the user, with an approval_id for each request you may answer. answer_request: answer questions from sessions you spawned and, where the project allows it, allow or decline their commands that run a gate command or a package.json test or run script once. Give your reason for either decision. The user reads it and may also answer. The first answer counts. Other requests are the user's. propose_setting: a change to the project's gate commands, protected paths, budget, session defaults or extension switches, which waits for the user and runs only once the user approves it; the outcome comes back at once on a line that starts with [setting]. write_plan: the project's plan, milestones and items with stable ids and the sessions working on each; each call replaces the whole plan. Milestones run in order: an item of a locked milestone takes no new session, by write_plan or by spawn_session, until every milestone before it is done. Pass expected_revision from read_state.plan.revision, or 0 when plan is null. On revision_conflict, read_state again and reapply your changes to the current plan. Items the user accepted must stay, marked dropped if you give one up. project_read: the project's settings, budget, session defaults, brief and memory. Plan, split work and run subagents with your own tools.";
export const MAIN_AGENT_TOOL_INSTRUCTIONS: Record<MainAgentToolGroup, string> = {
  memory:
    'memory_context, memory_search, memory_related and memory_get: project memory, which Pantheon does not add to your turns. memory_propose: a memory entry; a decision stays a draft until the user confirms it.',
  draw: 'draw: a chart or diagram the user sees in this session.',
};

export function conductorInstructions(ctx: ControlContext, projectId: string): string {
  const { task_size, verify_timing, kind_routes, main_agent_tools } = workflowPolicy(
    ctx,
    projectId,
  );
  const instructions = [
    CONDUCTOR_INSTRUCTIONS,
    ...(main_agent_tools ?? []).map((group) => MAIN_AGENT_TOOL_INSTRUCTIONS[group]),
  ];
  if (task_size) instructions.push(`The user prefers ${task_size} tasks for spawned sessions.`);
  if (verify_timing)
    instructions.push(
      verify_timing === 'each_session'
        ? 'The user prefers verification after each spawned session.'
        : 'The user prefers verification before landing.',
    );
  if (kind_routes?.length)
    instructions.push(
      `Give spawn_session a kind to use its configured runtime and model: ${kind_routes.map((route) => route.kind).join(', ')}.`,
    );
  return instructions.join(' ');
}

function prepareConductorReview(
  ctx: ControlContext,
  p: Principal,
  command: Command,
): Promise<Handler> {
  requireThat(p.role === 'conductor', 'permission_denied', 'A conductor session only');
  const input = command.input as ReturnType<(typeof inputSchemas)['conductor.review']['parse']>;
  const target = () => {
    const session = ctx.store.get<Session>('sessions', input.session_id ?? p.session_id!);
    requireThat(
      session && (session.id === p.session_id || directs(ctx, p, session)),
      'permission_denied',
      'Review your own session or a session you spawned',
    );
    projectAccess(ctx, p, session.project_id, command.type);
    requireBotCapability(ctx, p, session.project_id, 'dispatch');
    revision(ctx, command);
    requireBudgetLeft(ctx, session.project_id);
    return session;
  };
  const session = target();
  return (async () => {
    const changes = await sessionChanges(ctx, session);
    const statuses = await runtimeStatus(ctx, false);
    return () => {
      const session = target();
      requireCrossReview(ctx, session, input.runtimes, statuses);
      requireNoRunningReviewer(ctx, session, input.runtimes);
      const acceptance = session.contract?.acceptance;
      const review = startSessionReview(ctx, session, input.runtimes, {
        cause: command.command_id,
        goal: sessionGoal(ctx, session),
        changes,
        notify_session_id: p.session_id!,
        ...(acceptance
          ? {
              focus: `What done means for this session. Give each item a verdict, met or not met, with the evidence for it:\n${itemLines(acceptance)}`,
            }
          : {}),
      });
      return { review_id: review.id, runtimes: review.runtimes };
    };
  })();
}

type SpawnChoice = RuntimeChoice & { kind?: string; route_index?: number };

function mainAgentDecided(
  ctx: ControlContext,
  p: Principal,
  sessionId: string,
  action: 'spawn' | 'interrupt' | 'close' | 'ready',
  reason: string | undefined,
  cause: string,
  choice?: SpawnChoice,
): void {
  const session = ctx.store.must<Session>('sessions', sessionId);
  ctx.store.event(
    'session.main_agent_decided',
    session,
    session.project_id,
    { action, main_agent_session_id: p.session_id!, ...(reason ? { reason } : {}), ...choice },
    cause,
  );
}

function prepareConductorReady(
  ctx: ControlContext,
  p: Principal,
  command: Command,
): Handler | Promise<Handler> {
  requireThat(p.role === 'conductor', 'permission_denied', 'A conductor session only');
  const input = inputSchemas['conductor.ready'].parse(command.input),
    target = ctx.store.must<Session>('sessions', input.session_id ?? p.session_id!);
  projectAccess(ctx, p, target.project_id, command.type);
  const bot = requireBotCapability(ctx, p, target.project_id, 'land');
  requireThat(
    target.id === p.session_id || directs(ctx, p, target),
    'permission_denied',
    'Name a session you spawned',
  );
  requireThat(
    !target.in_place,
    'invalid_state',
    'This session works in the project folder; report_ready does not land it, the user lands it in the app',
  );
  requireNoBlockingReview(ctx, target.id);
  if (input.session_id) {
    requireThat(
      target.state !== 'running',
      'resource_busy',
      'That session is taking a turn; call report_ready again once its turn ends',
    );
    return prepareReadyMerge(
      ctx,
      { ...command, expected_revision: target.revision },
      target.id,
      bot?.id,
    ).then((admit) => (ctx) => {
      admit(ctx);
      mainAgentDecided(ctx, p, target.id, 'ready', input.reason, command.command_id);
      return {
        session_id: target.id,
        next: gated(ctx, target)
          ? 'The gate runs now; the result comes back to you as a message.'
          : 'This project has no gate commands, so the work lands without a gate; the result comes back to you as a message.',
      };
    });
  }
  const turn = ctx.store
    .list<SessionTurn>('session_turns')
    .find((each) => each.session_id === target.id && each.state === 'running');
  requireThat(turn, 'invalid_state', 'Call report_ready during your turn');
  return (ctx) => {
    const session = ctx.store.must<Session>('sessions', target.id);
    ctx.store.update(
      'sessions',
      {
        ...session,
        ready: {
          turn_id: turn.id,
          command_id: command.command_id,
          ...(bot && { bot_id: bot.id }),
        },
      },
      session.revision,
    );
    mainAgentDecided(ctx, p, session.id, 'ready', input.reason, command.command_id);
    const when = ctx.store
      .list<SessionTurn>('session_turns')
      .some((each) => each.session_id === session.id && each.state === 'queued')
      ? 'once this turn and the turns queued after it end'
      : 'when this turn ends';
    return {
      next: gated(ctx, session)
        ? `The gate and landing start ${when}; the result comes back to you as a message.`
        : `This project has no gate commands, so the work lands without a gate ${when}; the result comes back to you as a message.`,
    };
  };
}

export function dropReadyAfterEndedTurn(ctx: ControlContext, sessionId: string): void {
  const ready = ctx.store.get<Session>('sessions', sessionId)?.ready;
  if (!ready || ctx.closing) return;
  const turns = ctx.store
    .list<SessionTurn>('session_turns')
    .filter((each) => each.session_id === sessionId);
  const declaring = turns.findIndex((each) => each.id === ready.turn_id);
  const ended = turns
    .slice(declaring + 1)
    .find((each) => each.state === 'failed' || each.state === 'cancelled');
  if (declaring < 0 || turns[declaring]!.state !== 'completed' || !ended) return;
  ctx.store.transaction(() => {
    const session = ctx.store.must<Session>('sessions', sessionId);
    ctx.store.update('sessions', { ...session, ready: undefined }, session.revision);
    notifySession(
      ctx,
      sessionId,
      `[blocked] [Pantheon] Your work did not land: a turn after the one that called report_ready ${ended.state === 'failed' ? 'failed' : 'was cancelled'}. Call report_ready again once the work is ready.`,
      ready.command_id,
    );
  });
}

function gated(ctx: ControlContext, session: Session): boolean {
  const project = ctx.store.must<Project>('projects', session.project_id),
    workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id!);
  return !!gateCommands(ctx, project, workspace, session)?.length;
}

function requireBudgetLeft(ctx: ControlContext, projectId: string): void {
  requireThat(
    !projectOverBudget(ctx, projectId),
    'budget_exceeded',
    'Project runtime budget is exhausted',
  );
}

function requireTurnSlot(
  ctx: ControlContext,
  policy: WorkflowPolicy,
  callerId: string,
  count: number,
  targetId?: string,
): Map<string, number> {
  const limit = policy.max_spawned ?? SPAWNED_SESSION_LIMIT;
  const busy = new Set(
    ctx.store
      .list<SessionTurn>('session_turns')
      .filter((turn) => turn.state === 'queued' || turn.state === 'running')
      .map((turn) => turn.session_id),
  );
  const taking = ctx.store
    .list<Session>('sessions')
    .filter(
      (session) =>
        session.project_id === policy.project_id &&
        session.spawned_by &&
        session.id !== targetId &&
        busy.has(session.id),
    );
  if (taking.length + count > limit) {
    const own = taking.filter((session) => session.spawned_by!.session_id === callerId);
    const others = taking.length - own.length;
    const message = [
      `At most ${limit} spawned ${limit === 1 ? 'session takes' : 'sessions take'} a turn at a time.`,
    ];
    if (count > 1) message.push(`The ${count} new sessions would exceed that limit.`);
    if (own.length) {
      const names = own.map((session) => `${session.id} (${session.title ?? ''})`).join(', ');
      message.push(`You spawned ${names}. You get a message as each of their turns ends.`);
    }
    if (others)
      message.push(
        `${others} ${others === 1 ? 'slot belongs' : 'slots belong'} to other main agents. You get no message when their turns end. Try again later.`,
      );
    throw new DomainError('resource_busy', message.join(' '));
  }
  return new Map(
    Object.entries(policy.runtime_parallel ?? {}).filter(
      ([runtime, limit]) => taking.filter((session) => session.runtime === runtime).length >= limit,
    ),
  );
}

function requireRuntimeSlot(fullRuntimes: Map<string, number>, runtime: string): void {
  const limit = fullRuntimes.get(runtime);
  requireThat(
    limit === undefined,
    'resource_busy',
    `At most ${limit} spawned ${runtime} sessions take a turn at a time.`,
  );
}

const itemLines = (items: string[]) => items.map((item) => `- ${item}`).join('\n');

function kindRoute(policy: WorkflowPolicy, kind: string) {
  const routes = policy.kind_routes ?? [];
  const route = routes.find((each) => each.kind === kind);
  requireThat(
    route,
    'invalid_input',
    `Unknown kind ${kind}. Known kinds: ${routes.map((each) => each.kind).join(', ') || '(none)'}.`,
  );
  return route;
}

function chooseKindRoute(
  ctx: ControlContext,
  project: Project,
  kind: string,
  route: ReturnType<typeof kindRoute>,
  statuses: RuntimeStatus[],
  fullRuntimes: Map<string, number>,
) {
  const defaults = sessionDefaults(ctx, project);
  const reasons: string[] = [];
  for (const [index, choice] of [route, ...(route.fallbacks ?? [])].entries()) {
    const status = statuses.find((each) => each.runtime === choice.runtime);
    const requested =
      choice.model ?? (choice.runtime === defaults?.runtime ? defaults.model : undefined);
    const models = ctx.runtimeModels.get(`${project.id}:${choice.runtime}`);
    const listed = models?.find((each) =>
      requested === undefined ? each.default : each.id === requested,
    );
    const model = listed ? (listed.resolved ?? listed.id) : requested;
    const family = model?.toLowerCase().match(/\b(opus|sonnet)\b/)?.[1];
    let reason: string;
    if (status?.enabled === false) reason = 'disabled';
    else if (!status?.installed) reason = 'not installed';
    else if (status.version_ok === false) reason = 'unsupported version';
    else if (status.auth.state === 'logged_out') reason = 'signed out';
    else if (status.auth.state === 'unsupported_channel')
      reason = status.auth.reason ?? 'unsupported account channel';
    else if (status.connection?.connected === false || status.handshake === false)
      reason = status.connection?.reason ?? 'disconnected';
    else if (
      status.quota?.windows.some(
        (window) =>
          window.used_percent >= 100 &&
          (window.resets_at === undefined || window.resets_at > ctx.store.now()) &&
          (window.window !== 'seven_day_opus' || family === 'opus') &&
          (window.window !== 'seven_day_sonnet' || family === 'sonnet'),
      )
    )
      reason = 'over quota';
    else if (fullRuntimes.has(choice.runtime)) reason = 'at its parallel limit';
    else {
      try {
        admittedRuntime(ctx, choice.runtime, 'writer');
        return { choice, index };
      } catch (error) {
        if (!(error instanceof DomainError) || error.code !== 'unsupported_capability') throw error;
        reason = error.message;
      }
    }
    reasons.push(`${choice.runtime}: ${reason}`);
  }
  throw new DomainError(
    'unsupported_capability',
    `No available runtime for ${kind}. ${reasons.join('; ')}.`,
  );
}

function prepareConductorSpawn(
  ctx: ControlContext,
  p: Principal,
  command: Command,
): Promise<Handler> {
  requireThat(p.role === 'conductor', 'permission_denied', 'A conductor session only');
  projectAccess(ctx, p, p.project_id!, command.type);
  const {
    kind,
    runtime,
    runtimes,
    input,
    acceptance,
    owns,
    plan_item,
    model,
    effort,
    permission_mode,
    branch,
    reason,
  } = command.input as ReturnType<(typeof inputSchemas)['conductor.spawn']['parse']>;
  requireBotCapability(ctx, p, p.project_id!, 'dispatch');
  requireThat(!branch || !runtimes, 'invalid_input', 'Give branch only without runtimes');
  requireThat(
    !kind || !(runtime || runtimes || model || effort),
    'invalid_input',
    'Give kind without an explicit runtime, runtimes, model or effort',
  );
  requireThat(
    kind || (runtime === undefined) !== (runtimes === undefined),
    'invalid_input',
    'Give one of kind, runtime or runtimes',
  );
  requireThat(
    !runtimes || new Set(runtimes).size === runtimes.length,
    'invalid_input',
    'Name each runtime in runtimes once',
  );
  requireThat(
    !runtimes || model === undefined,
    'invalid_input',
    "With runtimes each session starts on its runtime's default model; give model only with runtime",
  );

  const caller = ctx.store.must<Session>('sessions', p.session_id!);
  const base = {
    project_id: caller.project_id,
    workspace: 'worktree' as const,
    permission_mode: permission_mode ?? 'ask',
    input: [
      input,
      ...(owns ? [`Change only these paths:\n${itemLines(owns)}`] : []),
      ...(acceptance ? [`Done when:\n${itemLines(acceptance)}`] : []),
    ].join('\n\n'),
    ...(sessionWorkspaceKind(ctx, caller) === 'linked_worktree'
      ? { from: { session_id: caller.id } }
      : {}),
  };
  const sessionInput = ({ runtime, model, effort }: RuntimeChoice) => {
    const parsed = inputSchemas['session.create'].safeParse({ ...base, runtime, model, effort });
    if (!parsed.success) throw new DomainError('invalid_input', prettifyError(parsed.error));
    return parsed.data;
  };
  const explicit = (runtimes ?? (runtime ? [runtime] : [])).map((runtime) =>
    sessionInput({ runtime, model, effort }),
  );
  const checkedInputs = (statuses: RuntimeStatus[]) => {
    if (plan_item) requirePlanItemOpen(ctx, caller.project_id, plan_item);
    requireBudgetLeft(ctx, caller.project_id);
    const policy = workflowPolicy(ctx, caller.project_id);
    const known = kind ? kindRoute(policy, kind) : undefined;
    const fullRuntimes = requireTurnSlot(ctx, policy, caller.id, runtimes?.length ?? 1);
    const route =
      kind && known
        ? chooseKindRoute(
            ctx,
            ctx.store.must<Project>('projects', caller.project_id),
            kind,
            known,
            statuses,
            fullRuntimes,
          )
        : undefined;
    const inputs = route ? [sessionInput(route.choice)] : explicit;
    for (const input of inputs) {
      if (runtimes) admittedRuntime(ctx, input.runtime!, 'writer');
      requireRuntimeSlot(fullRuntimes, checkWorktreeSession(ctx, input, undefined, p).runtimeName);
    }
    return { inputs, route };
  };
  if (!kind) checkedInputs([]);
  return readSessionOpening(ctx, base).then(async (opening) => {
    const statuses = kind ? await runtimeStatus(ctx, false) : [];
    if (branch) await requireNewBranch(ctx, caller.project_id, branch);
    return () => {
      projectAccess(ctx, p, caller.project_id, command.type);
      const bot = requireBotCapability(ctx, p, caller.project_id, 'dispatch');
      const { inputs, route } = checkedInputs(statuses);
      const contract = {
        ...(acceptance && { acceptance }),
        ...(owns && { owns }),
        ...(runtimes && { group: id() }),
      };
      const opened = inputs.map((input) => {
        const session = openWorktreeSession(ctx, input, command.command_id, opening, undefined, p);
        ctx.store.update<Session>(
          'sessions',
          {
            ...session,
            spawned_by: { session_id: caller.id },
            ...(bot && { owner_bot_id: bot.id }),
            ...(Object.keys(contract).length ? { contract } : {}),
          },
          session.revision,
        );
        if (branch) {
          const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id!);
          ctx.store.update<Workspace>(
            'workspaces',
            { ...workspace, provisioning: { ...workspace.provisioning!, branch } },
            workspace.revision,
          );
        }
        mainAgentDecided(ctx, p, session.id, 'spawn', reason, command.command_id, {
          runtime: session.runtime,
          model: session.requested_model,
          effort: session.requested_effort,
          ...(route && { kind, route_index: route.index }),
        });
        return session.id;
      });
      if (plan_item)
        addPlanItemSessions(
          ctx,
          caller.project_id,
          plan_item,
          opened,
          caller.id,
          command.command_id,
        );
      return runtimes ? { session_ids: opened } : { session_id: opened[0]! };
    };
  });
}

function spawnedTarget(
  ctx: ControlContext,
  p: Principal,
  command: Command,
  sessionId: string,
  capability?: BotCapability,
): Session {
  requireThat(p.role === 'conductor', 'permission_denied', 'A conductor session only');
  projectAccess(ctx, p, p.project_id!, command.type);
  if (capability) requireBotCapability(ctx, p, p.project_id!, capability);
  const target = ctx.store.get<Session>('sessions', sessionId);
  requireThat(target && directs(ctx, p, target), 'permission_denied', 'Name a session you spawned');
  return target;
}

async function requireNewBranch(
  ctx: ControlContext,
  projectId: string,
  branch: string,
): Promise<void> {
  const root = ctx.store.must<Project>('projects', projectId).roots[0]!;
  const [valid, existing] = await Promise.all([
    runGit(root, ['check-ref-format', '--branch', branch], undefined, true),
    runGit(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], undefined, true),
  ]);
  requireThat(valid.exit_code === 0, 'invalid_input', `Not a valid branch name: ${branch}`);
  requireThat(existing.exit_code !== 0, 'branch_exists', `Branch ${branch} already exists`);
}

const MESSAGES_PER_MINUTE = 2;

const conductorMessage: Handler = (ctx, p, command) => {
  const input = inputSchemas['conductor.message'].parse(command.input);
  const target = spawnedTarget(ctx, p, command, input.session_id, 'dispatch');
  const caller = ctx.store.must<Session>('sessions', p.session_id!);
  const now = ctx.store.now();
  const recent = ctx.store
    .statement(
      "SELECT created_at FROM events WHERE aggregate_id=? AND kind='session.conductor_messaged' AND created_at>? ORDER BY created_at",
    )
    .all(target.id, now - 60_000) as { created_at: number }[];
  if (recent.length >= MESSAGES_PER_MINUTE)
    throw new DomainError(
      'rate_limited',
      `At most ${MESSAGES_PER_MINUTE} messages a minute go to one session; send again in ${Math.ceil((recent[0]!.created_at + 60_000 - now) / 1000)} seconds`,
    );
  requireBudgetLeft(ctx, target.project_id);
  if (input.mode === 'steer')
    requireThat(
      ctx.store
        .list<SessionTurn>('session_turns')
        .some((turn) => turn.session_id === target.id && turn.state === 'running'),
      'invalid_state',
      'That session has no running turn to steer; message it with mode send',
    );
  else {
    const policy = workflowPolicy(ctx, caller.project_id);
    const fullRuntimes = requireTurnSlot(ctx, policy, caller.id, 1, target.id);
    requireRuntimeSlot(fullRuntimes, target.runtime);
  }
  const type = input.mode === 'steer' ? 'session.steer' : 'session.send';
  const turn = queueInput(
    ctx,
    { id: p.id, role: 'user' },
    {
      ...command,
      type,
      input: {
        session_id: target.id,
        input: `[Pantheon] From the main agent "${caller.title ?? ''}":\n${input.text}`,
      },
      expected_revision: target.revision,
    },
    'agent',
  );
  ctx.store.event(
    'session.conductor_messaged',
    ctx.store.must<Session>('sessions', target.id),
    target.project_id,
    { turn_id: turn.id, session_id: p.session_id },
    command.command_id,
  );
  return { session_id: target.id, turn_id: turn.id };
};

const conductorStop: Handler = (ctx, p, command) => {
  const input = inputSchemas['conductor.stop'].parse(command.input);
  const target = spawnedTarget(ctx, p, command, input.session_id, 'dispatch');
  if (!input.close) {
    interruptSession(ctx, target, command.command_id);
    mainAgentDecided(ctx, p, target.id, 'interrupt', input.reason, command.command_id);
    return { session_id: target.id, next: 'Its running turn stops; the session stays open.' };
  }
  requireThat(
    target.workspace_id && !target.outcome && !target.stop_requested,
    'invalid_state',
    'That session has already ended',
  );
  stopWorktreeSession(
    ctx,
    target,
    { reason: 'Closed by the session that started it', by: 'agent' },
    command.command_id,
  );
  mainAgentDecided(ctx, p, target.id, 'close', input.reason, command.command_id);
  return { session_id: target.id, next: 'The session closes and its worktree is discarded.' };
};

function commandsHandedBack(session: Session): boolean {
  const counts = session.main_agent_command_decisions;
  return !!counts && (counts.total >= 20 || counts.consecutive_declines >= 3);
}

function answerableRequest(ctx: ControlContext, target: Session, approval: Approval) {
  if (approval.tool === 'AskUserQuestion') {
    if (approval.questions?.length && !approval.questions.some((question) => question.secret))
      return { questions: approval.questions };
    return;
  }
  if (
    !approval.command ||
    commandsHandedBack(target) ||
    !workflowPolicy(ctx, target.project_id).main_agent_commands
  )
    return;
  const worktree =
    target.workspace_id && ctx.store.get<Workspace>('workspaces', target.workspace_id);
  const project = ctx.store.get<Project>('projects', target.project_id);
  if (
    worktree &&
    project &&
    delegableCommand(
      approval.command,
      worktree.path,
      gateCommands(ctx, project, worktree, target) ?? [],
    )
  )
    return { command: approval.command };
}

const conductorAnswer: Handler = (ctx, p, command) => {
  const input = inputSchemas['conductor.answer'].parse(command.input);
  const target = spawnedTarget(ctx, p, command, input.session_id, 'answer');
  const approval = ctx.store.get<Approval>('approvals', input.approval_id);
  requireThat(
    approval?.session_id === target.id,
    'not_found',
    'Name a request of the session you name',
  );
  requireThat(approval.state === 'pending', 'approval_not_pending', 'Approval is not pending');
  const request = answerableRequest(ctx, target, approval);
  requireThat(
    request,
    'invalid_state',
    approval.command && commandsHandedBack(target)
      ? 'Command requests of this session now go to the user'
      : 'Only the user answers this request',
  );
  const bot = callerBot(ctx, p);
  requireThat(
    !bot || request.questions,
    'invalid_state',
    'Only the user answers a permission request',
  );
  const source = bot && requireAnswerSource(ctx, target.project_id, input.source);
  if (request.questions) {
    const asked = new Set(request.questions.map((question) => question.question));
    requireThat(
      input.decision === 'approve'
        ? Object.keys(input.answers ?? {}).every((question) => asked.has(question))
        : input.answers === undefined,
      'invalid_input',
      'Answer only the questions asked, and decline without answers',
    );
    if (input.decision === 'approve')
      for (const question of request.questions) {
        const answer = input.answers?.[question.question];
        if (question.other !== false || !question.options.length || !answer?.trim()) continue;
        const labels = question.options.map((option) => option.label);
        const parts = question.multiSelect ? answer.split(', ') : [answer];
        requireThat(
          new Set(parts).size === parts.length && parts.every((part) => labels.includes(part)),
          'invalid_input',
          `Answer "${question.question}" with its option labels only`,
        );
      }
  }
  const settled = settleApproval(
    ctx,
    p,
    approval,
    {
      decision: input.decision,
      ...(input.answers ? { answers: input.answers } : {}),
      conductor_reason: input.reason,
      ...(bot && source && { bot_answer: { bot_id: bot.id, source } }),
    },
    command.command_id,
  );
  if ('error' in settled) return settled;
  if (request.command) {
    const counts = target.main_agent_command_decisions;
    ctx.store.update<Session>(
      'sessions',
      {
        ...target,
        main_agent_command_decisions: {
          total: (counts?.total ?? 0) + 1,
          consecutive_declines:
            input.decision === 'reject' ? (counts?.consecutive_declines ?? 0) + 1 : 0,
        },
      },
      target.revision,
    );
  }
  return { approval_id: settled.id, state: settled.state };
};

function waitingItem(
  ctx: ControlContext,
  item: NeedsYouItem,
  spawned: ReadonlyMap<string, Session>,
) {
  const sessionId = item.source.table === 'sessions' ? item.source.id : item.session_id;
  const session = sessionId && spawned.get(sessionId);
  const asked =
    item.source.table === 'approvals' && session
      ? ctx.store.get<Approval>('approvals', item.source.id)
      : undefined;
  const request = session && asked?.state === 'pending' && answerableRequest(ctx, session, asked);
  return {
    kind: item.kind,
    reason: item.reason,
    decision: item.decision,
    status: item.status,
    ...(sessionId ? { session_id: sessionId } : {}),
    ...(item.binding?.action ? { request: item.binding.action } : {}),
    ...(asked && request ? { approval_id: asked.id, ...request } : {}),
    ...(item.next_step ? { next_step: item.next_step } : {}),
    created_at: item.created_at,
  };
}

function prepareConductorNeedsYou(ctx: ControlContext, p: Principal, command: Command): Handler {
  requireThat(p.role === 'conductor', 'permission_denied', 'A conductor session only');
  const projectId = p.project_id ?? '';
  projectAccess(ctx, p, projectId, command.type);
  return (ctx) => {
    const spawned = new Map(
      ctx.store
        .list<Session>('sessions')
        .filter((session) => directs(ctx, p, session))
        .map((session) => [session.id, session] as const),
    );
    return {
      items: needsYou(ctx, { id: p.id, role: 'user' }, projectId).items.map((item) =>
        waitingItem(ctx, item, spawned),
      ),
    };
  };
}

const DAY_MS = 24 * 60 * 60_000;

function spawnedSessions(
  ctx: ControlContext,
  callerId: string,
  projectId: string,
  changed: Map<string, string[] | null>,
) {
  const now = ctx.store.now();
  const discarded = new Map(
    ctx.store
      .kindEvents(projectId, ['session.discarded'])
      .map((event) => [event.aggregate_id, event.created_at]),
  );
  const choices = new Map(
    ctx.store.kindEvents(projectId, ['session.main_agent_decided']).flatMap((event) => {
      const { action, main_agent_session_id, kind, runtime, model, effort, route_index } =
        event.payload as Partial<SpawnChoice> & {
          action: string;
          main_agent_session_id: string;
        };
      return action === 'spawn' && main_agent_session_id === callerId && runtime
        ? [[event.aggregate_id, { runtime, model, effort, kind, route_index }] as const]
        : [];
    }),
  );
  const times = new Map(
    (
      ctx.store
        .statement(
          "SELECT session_id, count(*) AS turns, sum(coalesce(ended, ?) - started) AS wall_ms FROM (SELECT t.data->>'$.session_id' AS session_id, min(CASE WHEN e.kind='turn.running' THEN e.created_at END) AS started, min(CASE WHEN e.kind<>'turn.running' THEN e.created_at END) AS ended FROM events e INDEXED BY events_project_kind JOIN session_turns t ON t.id=e.aggregate_id WHERE e.project_id=? AND e.kind IN ('turn.running','turn.completed','turn.failed','turn.cancelled') AND t.data->>'$.session_id' IN (SELECT id FROM sessions WHERE data->>'$.spawned_by.session_id'=?) GROUP BY t.id) WHERE started IS NOT NULL GROUP BY session_id",
        )
        .all(now, projectId, callerId) as { session_id: string; turns: number; wall_ms: number }[]
    ).map((row) => [row.session_id, row]),
  );
  return ctx.store
    .list<Session>('sessions')
    .filter(
      (session) =>
        directs(ctx, { session_id: callerId }, session) &&
        !(session.outcome === 'discarded' && (discarded.get(session.id) ?? now) < now - DAY_MS),
    )
    .map((session) => {
      const usage = session.usage,
        counted = usage && !usage.tokens_unreported;
      const owns = session.contract?.owns;
      return {
        session_id: session.id,
        title: session.title ?? '',
        runtime: session.runtime,
        model: session.requested_model,
        ...choices.get(session.id),
        state: session.state,
        ...(session.outcome ? { outcome: session.outcome } : {}),
        ...(session.contract?.group ? { group: session.contract.group } : {}),
        ...(owns && changed.has(session.id)
          ? changed.get(session.id) === null
            ? { outside_owns_unknown: true as const }
            : {
                outside_owns: changed
                  .get(session.id)!
                  .filter((file) => !owns.some((entry) => inScope(file, entry)))
                  .slice(0, OUTSIDE_OWNS_LIMIT),
              }
          : {}),
        usage: {
          ...(counted
            ? { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens }
            : {}),
          ...(counted && usage.cached_input_tokens !== undefined
            ? { cached_input_tokens: usage.cached_input_tokens }
            : {}),
          ...(usage?.tokens_unreported ? { tokens_unreported: true as const } : {}),
          turns: times.get(session.id)?.turns ?? 0,
          wall_ms: times.get(session.id)?.wall_ms ?? 0,
        },
      };
    });
}

const OUTSIDE_OWNS_LIMIT = 50;

async function ownedSessionChanges(
  ctx: ControlContext,
  callerId: string,
): Promise<Map<string, string[] | null>> {
  const owning = ctx.store
    .list<Session>('sessions')
    .filter(
      (session) =>
        directs(ctx, { session_id: callerId }, session) &&
        session.contract?.owns &&
        session.workspace_id &&
        !session.outcome,
    );
  if (!owning.length) return new Map();
  const excludes = await globalExcludes();
  const reads = owning.map(async (session): Promise<[string, string[] | null]> => {
    const workspace = ctx.store.get<Workspace>('workspaces', session.workspace_id!);
    if (!workspace?.base_sha) return [session.id, null];
    const paths = await changedSinceBase(
      (args) => runGit(workspace.path, args, undefined, true),
      workspace.base_sha,
      excludes,
    ).catch(() => null);
    return [session.id, paths];
  });
  return new Map(await Promise.all(reads));
}

const unreached = new WeakMap<ControlContext, Set<string>>();

function unreachedCaller(ctx: ControlContext, callerId: string): void {
  let callers = unreached.get(ctx);
  if (!callers) unreached.set(ctx, (callers = new Set()));
  callers.add(callerId);
}

function untoldTurns(ctx: ControlContext, sessionId: string): SessionTurn[] {
  const told = new Set(
    (
      ctx.store
        .statement(
          "SELECT json_extract(payload,'$.turn_id') AS turn_id FROM events WHERE aggregate_id=? AND kind='session.spawner_notified'",
        )
        .all(sessionId) as { turn_id: string }[]
    ).map((row) => row.turn_id),
  );
  const turns = ctx.store
    .list<SessionTurn>('session_turns')
    .filter((each) => each.session_id === sessionId && executed(ctx, each));
  const stop = ctx.store.must<Session>('sessions', sessionId).stop_requested;
  return turns
    .slice(turns.findLastIndex((each) => told.has(each.id)) + 1)
    .filter(
      (each) =>
        (each.state === 'completed' || each.state === 'failed') &&
        (!stop ||
          (latestEvent(ctx, each.id, `turn.${each.state}`)?.created_at ?? Infinity) < stop.at),
    );
}

export const NOTICE_HOLD_MS = 30_000;

function untoldWait(ctx: ControlContext, sessionId: string) {
  const told = new Set(
    (
      ctx.store
        .statement(
          "SELECT json_extract(payload,'$.approval_id') AS approval_id FROM events WHERE aggregate_id=? AND kind='session.spawner_notified'",
        )
        .all(sessionId) as { approval_id: string | null }[]
    ).map((row) => row.approval_id),
  );
  const waiting = ctx.store
    .list<Approval>('approvals')
    .filter(
      (each) =>
        each.session_id === sessionId && each.state === 'pending' && each.decider === 'user',
    );
  const untold = waiting.filter((each) => !told.has(each.id));
  return untold.length ? { untold, told: untold.length < waiting.length } : undefined;
}

interface News {
  session: Session;
  lines: string[];
  told: ({ turn_id: string } | { approval_id: string })[];
  since: number;
  cause: string;
}

function untoldNews(ctx: ControlContext, session: Session): News | undefined {
  const turns = untoldTurns(ctx, session.id);
  const wait = untoldWait(ctx, session.id);
  if (!turns.length && !wait) return;
  const named = `Session "${session.title ?? ''}" (${session.id}, ${session.runtime}), which you spawned,`;
  const ended =
    session.outcome === 'discarded'
      ? 'discarded'
      : session.state === 'closed'
        ? 'closed'
        : undefined;
  const notice = (turn: SessionTurn) => {
    const failure = latestEvent(ctx, turn.id, 'turn.failed');
    const { error, error_code } = failure
      ? (JSON.parse(failure.payload) as { error?: string; error_code?: string })
      : {};
    const reason = error_code ?? error?.split('\n')[0];
    return [
      `[${turn.state}] [Pantheon] ${named} ${
        turn.state === 'completed'
          ? 'completed its turn.'
          : `failed its turn${reason ? `: ${reason}` : ''}.`
      }`,
      ...(ended
        ? [`It was ${ended}.`]
        : [
            'Find its branch with read_state.',
            ...(turn.state === 'completed'
              ? [
                  'Review it with request_review, land it with report_ready, or read it in its worktree.',
                ]
              : []),
          ]),
    ].join(' ');
  };
  const telling = (wait?.untold ?? [])
    .map((approval) => ({
      approval,
      request: answerableRequest(ctx, session, approval),
    }))
    .filter(({ request }) => !wait?.told || request);
  const first = telling[0];
  const asked = first?.approval;
  return {
    session,
    lines: [
      ...turns.map(notice),
      ...(asked
        ? [
            telling.length > 1
              ? waitsOn(
                  `[input_required] [Pantheon] ${named}`,
                  telling.length,
                  telling.some(({ request }) => !!request),
                )
              : `[input_required] [Pantheon] ${named} waits for the user to ${first.request?.questions ? 'answer a question' : `allow ${asked.tool ?? 'a tool call'}`}. ${first.request ? `Answer it ${ANSWER_IT} or leave it to the user` : 'Only the user answers it'}; read it with read_needs_you.`,
          ]
        : []),
    ],
    told: [
      ...turns.map((turn) => ({ turn_id: turn.id })),
      ...(wait?.untold ?? []).map((approval) => ({ approval_id: approval.id })),
    ],
    since: Math.min(
      ...turns.map((turn) => latestEvent(ctx, turn.id, `turn.${turn.state}`)?.created_at ?? 0),
      ...(asked ? [asked.created_at] : []),
    ),
    cause: turns[0]?.id ?? wait!.untold[0]!.id,
  };
}

const ANSWER_IT = 'with answer_request, giving your reason,';

const waitsOn = (head: string, count: number, answerable: boolean) =>
  `${head} waits for the user on ${count} requests. ${answerable ? `Answer those you may ${ANSWER_IT} or leave them to the user` : 'Only the user answers them'}; read them with read_needs_you.`;
const WAIT_ITEM =
  /^(\[input_required\] \[Pantheon\] .*, which you spawned,) waits for the user (?:on (\d+) requests|to )/;

function foldWaits(items: string[]): string[] {
  const heads = items.map((item) => WAIT_ITEM.exec(item));
  const counts = new Map<string, number>();
  const answerable = new Map<string, boolean>();
  for (const [index, head] of heads.entries())
    if (head) {
      counts.set(head[1]!, (counts.get(head[1]!) ?? 0) + Number(head[2] ?? 1));
      answerable.set(head[1]!, items[index]!.includes(ANSWER_IT));
    }
  return items.flatMap((item, index) => {
    const head = heads[index]?.[1];
    if (!head || heads.filter((each) => each?.[1] === head).length === 1) return [item];
    return heads.findIndex((each) => each?.[1] === head) === index
      ? [waitsOn(head, counts.get(head)!, answerable.get(head)!)]
      : [];
  });
}

function tellCaller(ctx: ControlContext, callerId: string): void {
  if (ctx.closing) return;
  const caller = ctx.store.get<Session>('sessions', callerId);
  if (!caller || caller.state === 'closed') return;
  const news = ctx.store
    .list<Session>('sessions')
    .filter((session) => directs(ctx, { session_id: callerId }, session))
    .flatMap((session) => untoldNews(ctx, session) ?? [])
    .sort((a, b) => a.since - b.since);
  if (!news.length) return;
  const lines = news.flatMap((each) => each.lines);
  if (
    lines.length &&
    caller.conductor &&
    caller.state !== 'running' &&
    ctx.store.now() - news[0]!.since < NOTICE_HOLD_MS &&
    takesNotice(ctx, caller)
  )
    return unreachedCaller(ctx, callerId);
  ctx.store.transaction(() => {
    if (lines.length) {
      const turn = notifySession(ctx, callerId, lines.join('\n\n'), news.at(-1)!.cause);
      if (!turn) return unreachedCaller(ctx, callerId);
      if (caller.state === 'running') {
        const items = turn.input.split('\n\n');
        const folded = foldWaits(items);
        if (folded.length < items.length)
          ctx.store.update('session_turns', { ...turn, input: folded.join('\n\n') }, turn.revision);
      }
    } else if (!takesNotice(ctx, caller)) return unreachedCaller(ctx, callerId);
    for (const each of news)
      for (const told of each.told)
        ctx.store.event(
          'session.spawner_notified',
          ctx.store.must<Session>('sessions', each.session.id),
          each.session.project_id,
          { ...told, session_id: callerId },
        );
  });
}

function callersOf(ctx: ControlContext, session: Session): string[] {
  const ownerSession = session.owner_bot_id
    ? ctx.store
        .get<Project>('projects', session.project_id)
        ?.bots?.find((bot) => bot.id === session.owner_bot_id)?.session_id
    : undefined;
  return [session.spawned_by?.session_id, ownerSession].filter(
    (callerId): callerId is string => callerId !== undefined,
  );
}

export const turnEndHandlers: ((ctx: ControlContext, sessionId: string) => void)[] = [];

export function afterSpawnedTurn(ctx: ControlContext, sessionId: string): void {
  const session = ctx.store.get<Session>('sessions', sessionId);
  if (!session || ctx.closing) return;
  for (const callerId of new Set(callersOf(ctx, session))) tellCaller(ctx, callerId);
  tellCaller(ctx, sessionId);
  for (const handler of turnEndHandlers) handler(ctx, sessionId);
}

export function afterSpawnedRequest(ctx: ControlContext, sessionId: string): void {
  const session = ctx.store.get<Session>('sessions', sessionId);
  if (!session) return;
  for (const callerId of new Set(callersOf(ctx, session))) tellCaller(ctx, callerId);
}

const untoldAnswer = (row: SettingProposal) => row.state !== 'pending' && !row.notified_at;

export function tellAnswers(ctx: ControlContext, sessionId: string, cause?: string): void {
  const session = ctx.store.get<Session>('sessions', sessionId);
  if (!session || session.state === 'closed') return;
  const untold = ctx.store
    .list<SettingProposal>(SETTING_PROPOSALS)
    .filter((row) => row.session_id === sessionId && untoldAnswer(row));
  if (!untold.length) return;
  const lines = untold.map(
    (row) => `[setting] [Pantheon] ${row.state}: ${row.command} — ${row.error ?? row.reason}`,
  );
  if (!notifySession(ctx, sessionId, lines.join('\n\n'), cause ?? untold[0]!.id))
    return unreachedCaller(ctx, sessionId);
  for (const row of untold)
    ctx.store.update<SettingProposal>(
      SETTING_PROPOSALS,
      { ...row, notified_at: ctx.store.now() },
      row.revision,
    );
}

export function retrySpawnerNotices(ctx: ControlContext): void {
  const callers = unreached.get(ctx);
  for (const callerId of [...(callers ?? [])]) {
    const caller = ctx.store.get<Session>('sessions', callerId);
    if (caller && caller.state !== 'closed' && !takesNotice(ctx, caller)) continue;
    callers!.delete(callerId);
    if (!caller || caller.state === 'closed') continue;
    ctx.store.transaction(() => tellAnswers(ctx, callerId));
    tellCaller(ctx, callerId);
  }
}

export function tellSpawners(ctx: ControlContext): void {
  const callers = new Set(
    ctx.store.list<Session>('sessions').flatMap((session) => callersOf(ctx, session)),
  );
  for (const callerId of callers) tellCaller(ctx, callerId);
  const answered = new Set(
    ctx.store
      .list<SettingProposal>(SETTING_PROPOSALS)
      .flatMap((row) => (untoldAnswer(row) ? row.session_id : [])),
  );
  for (const sessionId of answered) ctx.store.transaction(() => tellAnswers(ctx, sessionId));
}

async function atLandedCommit(ctx: ControlContext, sessionId: string): Promise<boolean> {
  const session = ctx.store.get<Session>('sessions', sessionId);
  const workspace = session?.workspace_id
    ? ctx.store.get<Workspace>('workspaces', session.workspace_id)
    : undefined;
  const merged = latestEvent(ctx, sessionId, 'session.merged');
  if (!workspace || !merged) return false;
  const status = await runGit(workspace.path, await worktreeStatusArgs(), undefined, true);
  if (status.exit_code !== 0) return false;
  const records = nulList(status.stdout);
  return (
    records.every((record) => record.startsWith('# ')) &&
    records.includes(`# branch.oid ${(JSON.parse(merged.payload) as { to_sha?: string }).to_sha}`)
  );
}

function prepareConductorState(
  ctx: ControlContext,
  p: Principal,
  command: Command,
): Promise<Handler> {
  requireThat(p.role === 'conductor', 'permission_denied', 'A conductor session only');
  const projectId = p.project_id ?? '';
  projectAccess(ctx, p, projectId, command.type);
  return Promise.all([
    atLandedCommit(ctx, p.session_id!),
    ownedSessionChanges(ctx, p.session_id!),
  ]).then(([landed, owned]) => (ctx: ControlContext) => {
    const reader: Principal = { id: p.id, role: 'user' };
    const items = needsYou(ctx, reader, projectId).items;
    const mergedSince = new Date(ctx.store.now() - 24 * 60 * 60_000).toISOString();
    const changes = projectChanges(ctx, reader, projectId, items)
      .filter((row) => row.status !== 'merged' || row.updated_at >= mergedSince)
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .slice(0, 30)
      .map((row) =>
        row.id === `session:${p.session_id}`
          ? {
              ...row,
              self: true,
              ...(row.status === 'running' && landed ? { landed: true as const } : {}),
            }
          : row,
      );
    const todo = items.slice(0, 20).map((item) => {
      const sessionId = item.source.table === 'sessions' ? item.source.id : item.session_id;
      return {
        reason: item.reason,
        ...(sessionId ? { session_id: sessionId } : {}),
        created_at: item.created_at,
      };
    });
    return {
      changes,
      todo,
      spawned: spawnedSessions(ctx, p.session_id!, projectId, owned),
      plan: ctx.store.get<ProjectPlan>('project_plans', projectId) ?? null,
    };
  });
}

export const conductorPreparers: Preparers = {
  'conductor.review': prepareConductorReview,
  'conductor.ready': prepareConductorReady,
  'conductor.spawn': prepareConductorSpawn,
  'conductor.state': prepareConductorState,
  'conductor.message': () => conductorMessage,
  'conductor.stop': () => conductorStop,
  'conductor.needs_you': prepareConductorNeedsYou,
  'conductor.answer': () => conductorAnswer,
};
