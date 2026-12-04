import {
  DomainError,
  id,
  type Bot,
  type ChannelMessage,
  type ChannelSkip,
  type Project,
  type Session,
  type SessionTurn,
} from '@pantheon/domain';
import { insert, type ControlContext } from './context.js';
import { acceptInput, queuedTurn } from './session.js';
import { projectOverBudget } from './workflow-policy.js';

const BATCH_MS = 30_000;
const DAY_MS = 86_400_000;
const DEFAULT_WAKE: NonNullable<Bot['wake']> = { max_turns_per_day: 12, min_interval_seconds: 60 };

function noticeRefusal(
  ctx: ControlContext,
  session: Session,
): 'budget' | 'not_accepting' | undefined {
  if (session.delivery_coordinator) return 'not_accepting';
  if (projectOverBudget(ctx, session.project_id)) return 'budget';
  try {
    acceptInput(ctx, session, session.state === 'running' ? 'steer' : 'send');
  } catch (error) {
    if (error instanceof DomainError) return 'not_accepting';
    throw error;
  }
}

export function takesNotice(ctx: ControlContext, session: Session | undefined): session is Session {
  return session !== undefined && noticeRefusal(ctx, session) === undefined;
}

export function waitingNotice(turn: SessionTurn): boolean {
  return (
    turn.state === 'queued' &&
    turn.delivery === 'pending' &&
    (turn.origin === 'notice' || turn.origin === 'tracker')
  );
}

export function notifySession(
  ctx: ControlContext,
  sessionId: string,
  text: string,
  cause: string,
): SessionTurn | undefined {
  const session = ctx.store.get<Session>('sessions', sessionId);
  if (!session) return;
  const project = ctx.store.must<Project>('projects', session.project_id);
  const resident = project.resident?.session_id === sessionId;
  const reason = noticeRefusal(ctx, session);
  if (reason) {
    if (resident)
      ctx.store.event(
        'resident.wake_skipped',
        session,
        project.id,
        { session_id: sessionId, reason, cause },
        cause,
      );
    return;
  }
  const running = session.state === 'running';
  const waiting = running
    ? ctx.store
        .list<SessionTurn>('session_turns')
        .find((turn) => turn.session_id === session.id && waitingNotice(turn))
    : undefined;
  const turn = waiting
    ? ctx.store.update(
        'session_turns',
        { ...waiting, input: `${waiting.input}\n\n${text}` },
        waiting.revision,
      )
    : queueTurn(ctx, session, text, 'notice', cause);
  if (resident)
    ctx.store.event(
      'resident.woken',
      ctx.store.must<Session>('sessions', sessionId),
      project.id,
      { session_id: sessionId, turn_id: turn.id, cause },
      cause,
    );
  return turn;
}

export function queueTurn(
  ctx: ControlContext,
  session: Session,
  input: string,
  origin: NonNullable<SessionTurn['origin']>,
  cause: string,
  extras?: Pick<SessionTurn, 'attachments' | 'skills' | 'refs' | 'reference_context' | 'handoff'>,
): SessionTurn {
  const turn: SessionTurn = { ...queuedTurn(session, input, 'send', extras), origin };
  if (session.state !== 'running') {
    const { archived_at, ...rest } = session;
    const next = ctx.store.update(
      'sessions',
      {
        ...rest,
        state: 'running' as const,
        turn_count: session.turn_count + 1,
        merge: session.merge?.state === 'blocked' ? session.merge : undefined,
      },
      session.revision,
    );
    if (archived_at) ctx.store.event('session.unarchived', next, next.project_id, {}, cause);
    ctx.store.enqueue('session.turn', { turn_id: turn.id });
  } else
    ctx.store.update(
      'sessions',
      { ...session, turn_count: session.turn_count + 1 },
      session.revision,
    );
  insert(ctx, 'session_turns', turn, 'turn.queued', session.project_id, cause);
  ctx.store.event('session.turn.delivery', turn, turn.project_id, { delivery: 'pending' }, cause);
  return turn;
}

export function openSideSession(
  ctx: ControlContext,
  project: Project,
  purpose: 'baseline' | 'change_story' | 'intro',
  runtimeName: string,
  brief: string,
  binding: Pick<Session, 'baseline' | 'change_story' | 'intro'>,
  choice: { model?: string; effort?: Session['requested_effort'] } = {},
  cause?: string,
): Session {
  const session: Session = {
    id: id(),
    revision: 1,
    project_id: project.id,
    runtime: runtimeName,
    device_id: 'local',
    state: 'running',
    turn_count: 1,
    ...binding,
    ...(choice.model !== undefined && { requested_model: choice.model }),
    ...(choice.effort !== undefined && { requested_effort: choice.effort }),
  };
  ctx.store.insert('sessions', session);
  const turn = queuedTurn(session, brief, 'send');
  ctx.store.insert('session_turns', turn);
  ctx.store.enqueue('session.turn', { turn_id: turn.id });
  ctx.store.event('session.opened', session, project.id, { purpose }, cause);
  ctx.store.event('turn.queued', turn, project.id, { purpose }, cause);
  return session;
}

export function lastDelivered(
  ctx: ControlContext,
  projectId: string,
  botId: string,
): ChannelMessage | undefined {
  const row = ctx.store
    .statement(
      `SELECT m.data FROM channel_messages m, json_each(m.data,'$.delivered_to') d
       WHERE m.data->>'$.project_id'=? AND d.value=?
       ORDER BY m.data->>'$.created_at' DESC, m.rowid DESC LIMIT 1`,
    )
    .get(projectId, botId) as { data: string } | undefined;
  return row && (JSON.parse(row.data) as ChannelMessage);
}

function overWakeLimit(ctx: ControlContext, projectId: string, bot: Bot, now: number): boolean {
  const wake = bot.wake ?? DEFAULT_WAKE;
  const minute = Math.floor((now % DAY_MS) / 60_000);
  const start = wake.quiet_start_utc,
    end = wake.quiet_end_utc;
  if (
    start !== undefined &&
    end !== undefined &&
    (start < end ? minute >= start && minute < end : minute >= start || minute < end)
  )
    return true;
  const woken = ctx.store
    .statement(
      `SELECT count(*) FILTER (WHERE m.data->>'$.created_at'>=?) AS daily,
              max(m.data->>'$.created_at') AS latest
       FROM channel_messages m, json_each(m.data,'$.woken') w
       WHERE m.data->>'$.project_id'=? AND m.data->>'$.author.kind'!='user' AND w.value=?`,
    )
    .get(Math.floor(now / DAY_MS) * DAY_MS, projectId, bot.id);
  if (Number(woken?.daily ?? 0) >= wake.max_turns_per_day) return true;
  return woken?.latest != null && now - Number(woken.latest) < wake.min_interval_seconds * 1000;
}

function deliver(
  ctx: ControlContext,
  projectId: string,
  target: Bot,
  text: string,
  fromBot: boolean,
  now: number,
  cause: string,
): 'joined' | 'woken' | ChannelSkip {
  const session = target.session_id
    ? ctx.store.get<Session>('sessions', target.session_id)
    : undefined;
  if (session?.bot_id !== target.id) return 'not_accepting';
  if (projectOverBudget(ctx, projectId)) return 'budget';
  const last = lastDelivered(ctx, projectId, target.id);
  const joined = last !== undefined && now - last.created_at < BATCH_MS;
  if (fromBot && !joined && overWakeLimit(ctx, projectId, target, now)) return 'wake_limit';
  if (!notifySession(ctx, session.id, text, cause)) return 'not_accepting';
  return joined ? 'joined' : 'woken';
}

export function route(
  ctx: ControlContext,
  projectId: string,
  targets: Bot[],
  text: string,
  limited: boolean,
  now: number,
  cause: string,
): Pick<ChannelMessage, 'delivered_to' | 'woken' | 'skipped'> {
  const delivered_to: string[] = [],
    woken: string[] = [],
    skipped: NonNullable<ChannelMessage['skipped']> = [];
  for (const target of targets) {
    const outcome = deliver(ctx, projectId, target, text, limited, now, cause);
    if (outcome === 'joined' || outcome === 'woken') delivered_to.push(target.id);
    if (outcome === 'woken') woken.push(target.id);
    else if (outcome !== 'joined') skipped.push({ bot_id: target.id, reason: outcome });
  }
  return { delivered_to, woken, ...(skipped.length > 0 && { skipped }) };
}

export function posted(
  ctx: ControlContext,
  message: ChannelMessage,
  cause: string,
): ChannelMessage {
  const { delivered_to, hop, skipped } = message;
  ctx.store.event(
    'channel.posted',
    message,
    message.project_id,
    {
      message_id: message.id,
      author: message.author,
      delivered_to,
      hop,
      truncated: message.truncated === true,
      ...(skipped && { skipped }),
      ...(message.progress && { progress: true }),
    },
    cause,
  );
  return message;
}

export function postSystem(
  ctx: ControlContext,
  projectId: string,
  targets: Bot[],
  text: string,
  cause: string,
  deliveryId?: string,
): ChannelMessage {
  const messageId = id();
  const now = ctx.store.now();
  const notice = `[Pantheon] Channel message ${messageId} from Pantheon${deliveryId ? ` in the thread of delivery ${deliveryId}` : ''}:\n${text}`;
  const message: ChannelMessage = {
    id: messageId,
    revision: 1,
    project_id: projectId,
    author: { kind: 'system' },
    text,
    ...(deliveryId && { thread: { delivery_id: deliveryId } }),
    mentions: [],
    root_id: messageId,
    hop: 0,
    created_at: now,
    ...route(ctx, projectId, targets, notice, true, now, cause),
  };
  ctx.store.insert('channel_messages', message);
  return posted(ctx, message, cause);
}
