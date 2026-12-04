import type {
  Bot,
  ChannelMessage,
  Delivery,
  Project,
  Session,
  SessionTurn,
  Workspace,
} from '@pantheon/domain';
import { botSessionInput } from './bot-commands.js';
import { bindBotSession } from './bots.js';
import { turnEndHandlers } from './conductor.js';
import { rollbackTransaction, sessionBot, type ControlContext } from './context.js';
import { recordNote } from './memory.js';
import { turnReply } from './progress.js';
import { notifySession, postSystem } from './session-wake.js';
import {
  checkWorktreeSession,
  openWorktreeSession,
  readSessionOpening,
} from './workbench-session-create.js';
import { readMergeWorktree } from './workbench-merge.js';
import { stopWorktreeSession } from './workbench-session-stop.js';
import { projectOverBudget } from './workflow-policy.js';

const ROTATE_AT = 0.8;
const NOTE_LIMIT = 8000;
const HANDOFF_PROMPT =
  "[Pantheon] Your conversation is near its context limit, so you move to a new session once this turn ends. Reply with your handoff note and nothing else: the work in progress with its delivery and session ids, what you promised the user, the user's preferences and decisions not yet in project memory, and your next steps. Your next session starts from this note. Do not message the user.";
const rotating = new WeakMap<ControlContext, Set<string>>();

const handoffKey = (bot: Bot) => `bot/${bot.id}/handoff`;

function nearLimit(session: Session): boolean {
  const used = session.usage?.context_tokens;
  const limit = session.auto_compact_at_tokens ?? session.usage?.context_window;
  return used !== undefined && limit !== undefined && used >= ROTATE_AT * limit;
}

function askedTurn(ctx: ControlContext, sessionId: string): { turn_id?: string } | undefined {
  const row = ctx.store
    .statement(
      "SELECT payload FROM events WHERE aggregate_id=? AND kind='bot.rotating' ORDER BY sequence DESC LIMIT 1",
    )
    .get(sessionId) as { payload: string } | undefined;
  return row && (JSON.parse(row.payload) as { turn_id?: string });
}

function hold(ctx: ControlContext, session: Session, bot: Bot, why: string, cause: string): void {
  if (
    ctx.store
      .kindEvents(session.project_id, ['bot.rotation_held'])
      .some((e) => e.aggregate_id === session.id)
  )
    return;
  ctx.store.event('bot.rotation_held', session, session.project_id, { bot_id: bot.id }, cause);
  postSystem(
    ctx,
    session.project_id,
    [],
    `${bot.name} is near the context limit of session ${session.id} and stays in it: ${why}`,
    cause,
  );
}

function overBudget(ctx: ControlContext, session: Session, bot: Bot, cause: string): boolean {
  if (!projectOverBudget(ctx, session.project_id)) return false;
  hold(ctx, session, bot, "the project's budget is spent, so no new session opens.", cause);
  return true;
}

async function unlanded(ctx: ControlContext, session: Session): Promise<boolean> {
  const workspace =
    session.workspace_id && !session.outcome
      ? ctx.store.get<Workspace>('workspaces', session.workspace_id)
      : undefined;
  if (!workspace || workspace.kind === 'in_place') return false;
  const worktree = await readMergeWorktree(ctx, session, workspace, Infinity);
  return !worktree || !worktree.clean || worktree.head !== workspace.base_sha;
}

function busy(ctx: ControlContext, sessionId: string, turnId: string | undefined): boolean {
  return !!ctx.store
    .statement(
      "SELECT 1 FROM session_turns WHERE data->>'$.session_id'=? AND id<>? AND json_extract(data,'$.state') IN ('queued','running') LIMIT 1",
    )
    .get(sessionId, turnId ?? '');
}

function rows<T>(ctx: ControlContext, sql: string, ...values: string[]): T[] {
  return (ctx.store.statement(sql).all(...values) as { data: string }[]).map(
    (row) => JSON.parse(row.data) as T,
  );
}

function assembledNote(ctx: ControlContext, projectId: string, bot: Bot): string {
  const cards = rows<ChannelMessage>(
    ctx,
    `SELECT data FROM channel_messages
     WHERE data->>'$.project_id'=? AND data->>'$.author.bot_id'=? AND data->>'$.progress'=1
     ORDER BY coalesce(data->>'$.updated_at',data->>'$.created_at') DESC LIMIT 20`,
    projectId,
    bot.id,
  );
  const deliveries = rows<Delivery>(
    ctx,
    "SELECT data FROM deliveries WHERE data->>'$.project_id'=? AND data->>'$.owner_bot_id'=? ORDER BY rowid",
    projectId,
    bot.id,
  );
  return [
    'Your earlier session wrote no handoff note; Pantheon put this one together.',
    'Your progress cards:',
    ...(cards.length
      ? cards.map((card) => `- delivery ${card.thread?.delivery_id ?? ''}: ${card.text}`)
      : ['- none']),
    'Deliveries you own:',
    ...(deliveries.length
      ? deliveries.map(
          (delivery) =>
            `- ${delivery.id} ${delivery.title}: ${delivery.branch} to ${delivery.target_branch}${delivery.taken_over_at !== undefined ? ', taken over by the user' : ''}`,
        )
      : ['- none']),
  ].join('\n');
}

async function rotate(
  ctx: ControlContext,
  sessionId: string,
  turnId: string | undefined,
  cause: string,
): Promise<void> {
  const old = ctx.store.must<Session>('sessions', sessionId);
  const bot = sessionBot(ctx, old);
  if (!bot) return;
  if (projectOverBudget(ctx, old.project_id)) {
    ctx.store.transaction(() => overBudget(ctx, old, bot, cause));
    return;
  }
  const written = turnId ? turnReply(ctx, sessionId, turnId).trim().slice(0, NOTE_LIMIT) : '';
  const text = written || assembledNote(ctx, old.project_id, bot);
  const input = botSessionInput(
    {
      project_id: old.project_id,
      name: bot.name,
      function: bot.function,
      instructions: bot.instructions,
      runtime: bot.runtime,
      model: bot.model,
    },
    `You carry on from your earlier session ${old.id}, which neared its context limit. Its handoff note, kept in project memory under ${handoffKey(bot)}:\n\n${text}`,
  );
  checkWorktreeSession(ctx, input);
  const opening = await readSessionOpening(ctx, input);
  const changed = await unlanded(ctx, old);
  rollbackTransaction(ctx, () => {
    const session = ctx.store.get<Session>('sessions', sessionId);
    const current = session && sessionBot(ctx, session);
    if (!session || !current || session.stop_requested || ctx.closing) return;
    if (overBudget(ctx, session, current, cause)) return;
    if (busy(ctx, sessionId, turnId)) return;
    if (changed) {
      hold(
        ctx,
        session,
        current,
        'its worktree has changes that are not landed, so it must land or hand off its changes first.',
        cause,
      );
      return;
    }
    const note = recordNote(
      ctx,
      {
        project_id: session.project_id,
        key: handoffKey(current),
        title: `Handoff of ${current.name}`,
        text,
      },
      sessionId,
      cause,
    );
    const next = openWorktreeSession(ctx, input, cause, opening);
    bindBotSession(ctx, next.id, current.id, current.name);
    const project = ctx.store.must<Project>('projects', session.project_id);
    const saved = ctx.store.update<Project>(
      'projects',
      {
        ...project,
        bots: project.bots?.map((each) =>
          each.id === current.id ? { ...each, session_id: next.id } : each,
        ),
        ...(project.resident?.session_id === sessionId && {
          resident: { ...project.resident, session_id: next.id },
        }),
      },
      project.revision,
    );
    const stopping = ctx.store.must<Session>('sessions', sessionId);
    if (stopping.workspace_id && !stopping.outcome)
      stopWorktreeSession(
        ctx,
        stopping,
        { reason: 'Its bot moved to a new session', by: 'user' },
        cause,
      );
    ctx.store.event(
      'bot.rotated',
      saved,
      saved.id,
      { bot_id: current.id, from_session_id: sessionId, session_id: next.id, memory_id: note.id },
      cause,
    );
  });
}

function startRotation(
  ctx: ControlContext,
  sessionId: string,
  turnId: string | undefined,
  cause: string,
): void {
  const running = rotating.get(ctx) ?? new Set<string>();
  rotating.set(ctx, running);
  if (running.has(sessionId)) return;
  running.add(sessionId);
  const work: Promise<void> = rotate(ctx, sessionId, turnId, cause)
    .catch((error) => {
      if (!ctx.closing) ctx.diagnostic(error);
    })
    .finally(() => {
      running.delete(sessionId);
      ctx.completions.delete(work);
      if (!ctx.closing) ctx.changed();
    });
  ctx.completions.add(work);
}

function rotateBot(ctx: ControlContext, sessionId: string): void {
  const session = ctx.store.get<Session>('sessions', sessionId);
  const bot = session && sessionBot(ctx, session);
  if (!session || !bot || ctx.closing || session.stop_requested) return;
  const cause = `bot-rotation:${sessionId}`;
  const asked = askedTurn(ctx, sessionId);
  if (asked) {
    const state = asked.turn_id
      ? ctx.store.get<SessionTurn>('session_turns', asked.turn_id)?.state
      : undefined;
    if (state !== 'queued' && state !== 'running')
      startRotation(ctx, sessionId, asked.turn_id, cause);
    return;
  }
  if (!nearLimit(session)) return;
  const turn = ctx.store.transaction(() => {
    if (overBudget(ctx, session, bot, cause)) return null;
    const queued = notifySession(ctx, sessionId, HANDOFF_PROMPT, cause);
    ctx.store.event(
      'bot.rotating',
      ctx.store.must<Session>('sessions', sessionId),
      session.project_id,
      { bot_id: bot.id, session_id: sessionId, ...(queued && { turn_id: queued.id }) },
      cause,
    );
    return queued;
  });
  if (turn === undefined) startRotation(ctx, sessionId, undefined, cause);
}

turnEndHandlers.push(rotateBot);
