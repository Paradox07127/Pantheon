import {
  id,
  requireThat,
  type Bot,
  type BotAnswerSource,
  type BotCapability,
  type Delivery,
  type Principal,
  type Project,
  type Session,
  type SessionTurn,
  type Workspace,
} from '@pantheon/domain';
import { BOT_TEMPLATES, botTools, type Command, type ProjectBots } from '@pantheon/protocol';
import { projectAccess, sessionBot, type ControlContext } from './context.js';
import { current } from './memory-access.js';

export function requireBotCapability(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
  capability: BotCapability,
): Bot | undefined {
  const session = p.session_id ? ctx.store.get<Session>('sessions', p.session_id) : undefined;
  if (!session?.bot_id) return;
  const bot = sessionBot(ctx, session);
  requireThat(bot, 'permission_denied', 'This session no longer runs a bot of this project');
  requireThat(
    session.project_id === projectId && p.project_id === projectId,
    'permission_denied',
    'A bot acts only in its own project',
  );
  requireThat(
    bot.capabilities.includes(capability),
    'permission_denied',
    `This bot lacks the ${capability} capability`,
  );
  return bot;
}

export function callerBot(ctx: ControlContext, p: Principal): Bot | undefined {
  const session = p.session_id ? ctx.store.get<Session>('sessions', p.session_id) : undefined;
  return session && sessionBot(ctx, session);
}

const BOT_READS = new Set<string>([
  'conductor.state',
  'conductor.needs_you',
  'channel.read',
  'delivery.read',
  'session.read',
]);
const BOT_TOOL_COMMANDS = new Set<string>(Object.values(botTools));

export function recordBotCall(
  ctx: ControlContext,
  p: Principal,
  command: Command,
  receipt: unknown,
): void {
  if (
    BOT_READS.has(command.type) ||
    !(command.type.startsWith('conductor.') || BOT_TOOL_COMMANDS.has(command.type))
  )
    return;
  const bot = callerBot(ctx, p);
  if (!bot) return;
  const session = ctx.store.must<Session>('sessions', p.session_id!);
  const input = command.input as Record<string, unknown>;
  const result = (receipt ?? {}) as Record<string, unknown>;
  const target = [
    input.delivery_id,
    input.session_id,
    result.delivery_id,
    result.session_id,
    result.session_ids,
    command.type === 'delivery.create' ? result.id : undefined,
    command.type === 'conductor.review' || command.type === 'conductor.ready'
      ? session.id
      : undefined,
  ].find((each) => typeof each === 'string' || Array.isArray(each)) as
    string | string[] | undefined;
  ctx.store.event(
    'bot.called',
    session,
    session.project_id,
    { bot_id: bot.id, session_id: session.id, type: command.type, ...(target && { target }) },
    command.command_id,
  );
}

export function userOrBot(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
  capability: BotCapability,
  delivery?: Delivery,
): Bot | undefined {
  if (p.role === 'user' && !p.session_id) return;
  const bot = requireBotCapability(ctx, p, projectId, capability);
  requireThat(bot, 'permission_denied', 'Authenticated user required');
  if (delivery) requireDeliveryOwner(delivery, bot);
  return bot;
}

function requireDeliveryOwner(delivery: Delivery, bot: Bot): void {
  requireThat(
    delivery.owner_bot_id === bot.id,
    'permission_denied',
    'Only the bot that owns this delivery may act on it',
  );
  requireThat(
    delivery.taken_over_at === undefined,
    'permission_denied',
    'The user has taken over this delivery; wait until they hand it back',
  );
}

export function takeOverDelivery(
  ctx: ControlContext,
  p: Principal,
  deliveryId: string,
  cause: string,
): void {
  if (p.role !== 'user' || p.session_id) return;
  const delivery = ctx.store.get<Delivery>('deliveries', deliveryId);
  if (!delivery?.owner_bot_id || delivery.taken_over_at !== undefined) return;
  const next = ctx.store.update<Delivery>(
    'deliveries',
    { ...delivery, taken_over_at: ctx.store.now() },
    delivery.revision,
  );
  ctx.store.event(
    'delivery.taken_over',
    next,
    next.project_id,
    { delivery_id: next.id, bot_id: next.owner_bot_id },
    cause,
  );
}

function sessionDeliveries(ctx: ControlContext, session: Session): Delivery[] {
  const workspace = session.workspace_id
    ? ctx.store.get<Workspace>('workspaces', session.workspace_id)
    : undefined;
  const branch = workspace?.provisioning?.branch;
  const handedOff = new Set(
    ctx.store
      .statement(
        "SELECT data->>'$.delivery_id' AS id FROM delivery_handoffs WHERE data->>'$.session_id'=?",
      )
      .all(session.id)
      .map((row) => String(row.id)),
  );
  return ctx.store
    .statement(
      "SELECT data FROM deliveries WHERE data->>'$.project_id'=? AND data->>'$.owner_bot_id' IS NOT NULL",
    )
    .all(session.project_id)
    .map((row) => JSON.parse(String(row.data)) as Delivery)
    .filter(
      (delivery) =>
        handedOff.has(delivery.id) ||
        (branch !== undefined && delivery.branch === branch && delivery.root === workspace?.source),
    );
}

export function takeOverSessionDeliveries(
  ctx: ControlContext,
  p: Principal,
  session: Session,
  cause: string,
): void {
  if (!session.owner_bot_id) return;
  for (const delivery of sessionDeliveries(ctx, session))
    takeOverDelivery(ctx, p, delivery.id, cause);
}

export function botRefusal(
  ctx: ControlContext,
  projectId: string,
  botId: string | undefined,
  capability: BotCapability,
  deliveries: Delivery[],
): string | undefined {
  const bot = ctx.store
    .get<Project>('projects', projectId)
    ?.bots?.find((each) => botId !== undefined && each.id === botId);
  if (!bot) return 'bot_removed';
  if (!bot.capabilities.includes(capability)) return `bot_lacks_${capability}`;
  if (deliveries.some((delivery) => delivery.owner_bot_id !== bot.id)) return 'bot_not_owner';
  if (deliveries.some((delivery) => delivery.taken_over_at !== undefined))
    return 'delivery_taken_over';
}

export function sessionBotRefusal(
  ctx: ControlContext,
  session: Session,
  botId: string,
  capability: BotCapability,
): string | undefined {
  return botRefusal(ctx, session.project_id, botId, capability, sessionDeliveries(ctx, session));
}

export function requesterRefusal(
  ctx: ControlContext,
  requestedBy: string,
  delivery: Delivery,
  capability: BotCapability,
): string | undefined {
  if (!requestedBy.startsWith('session:')) return;
  const session = ctx.store.get<Session>('sessions', requestedBy.slice('session:'.length));
  return botRefusal(ctx, delivery.project_id, session?.bot_id, capability, [delivery]);
}

export function directs(
  ctx: ControlContext,
  p: Pick<Principal, 'session_id'>,
  target: Session,
): boolean {
  if (!p.session_id) return false;
  const caller = ctx.store.get<Session>('sessions', p.session_id);
  const bot = caller && sessionBot(ctx, caller);
  if (!bot) return !caller?.bot_id && target.spawned_by?.session_id === p.session_id;
  return (
    (target.spawned_by?.session_id === p.session_id ||
      (caller.project_id === target.project_id && target.owner_bot_id === bot.id)) &&
    !sessionDeliveries(ctx, target).some((delivery) => delivery.taken_over_at !== undefined)
  );
}

export function saveBots(
  ctx: ControlContext,
  project: Project,
  bots: Bot[],
  kind: string,
  botId: string,
  cause: string,
): Project {
  const next = ctx.store.update('projects', { ...project, bots }, project.revision);
  ctx.store.event(kind, next, project.id, { bot_id: botId }, cause);
  return next;
}

export function bindBotSession(
  ctx: ControlContext,
  sessionId: string,
  botId: string | undefined,
  title?: string,
): void {
  const session = ctx.store.must<Session>('sessions', sessionId);
  ctx.store.update<Session>(
    'sessions',
    { ...session, bot_id: botId, ...(title && { title, title_source: 'user' as const }) },
    session.revision,
  );
}

export function freeBotName(project: Project, name: string, botId?: string): boolean {
  const key = name.trim().toLowerCase();
  return !(project.bots ?? []).some(
    (bot) => bot.id !== botId && bot.name.trim().toLowerCase() === key,
  );
}

export function residentBot(
  ctx: ControlContext,
  project: Project,
  session: Session,
  cause: string,
): Project {
  const bots = project.bots ?? [];
  const current = bots.find((bot) => bot.default);
  if (current?.session_id === session.id && session.bot_id === current.id) return project;
  let name = 'Coordinator';
  for (let n = 2; !freeBotName(project, name, current?.id); n++) name = `Coordinator ${n}`;
  const bot: Bot = current
    ? { ...current, session_id: session.id }
    : {
        id: id(),
        name,
        function:
          'Answers messages that name no bot and hands work to the bot whose function fits.',
        capabilities: [...BOT_TEMPLATES.coordinator.capabilities],
        subscriptions: [...BOT_TEMPLATES.coordinator.subscriptions],
        runtime: session.runtime,
        ...(session.requested_model !== undefined && { model: session.requested_model }),
        session_id: session.id,
        default: true,
      };
  bindBotSession(ctx, session.id, bot.id);
  return saveBots(
    ctx,
    project,
    current ? bots.map((each) => (each.id === bot.id ? bot : each)) : [...bots, bot],
    current ? 'bot.updated' : 'bot.created',
    bot.id,
    cause,
  );
}

export function addResidentBots(ctx: ControlContext): void {
  for (const project of ctx.store.list<Project>('projects')) {
    if (!project.resident || project.bots?.length) continue;
    const session = ctx.store.get<Session>('sessions', project.resident.session_id);
    if (session) residentBot(ctx, project, session, '');
  }
}

export function projectBots(ctx: ControlContext, p: Principal, projectId: string): ProjectBots {
  projectAccess(ctx, p, projectId, 'project.read');
  const paused = ctx.store
    .statement(
      `SELECT data->>'$.bot_id' AS bot_id, data->>'$.delivery_id' AS delivery_id
       FROM seen_cursors WHERE id GLOB 'channel-stall:*'
       AND data->>'$.project_id'=? AND data->>'$.paused_at' IS NOT NULL ORDER BY rowid`,
    )
    .all(projectId) as { bot_id: string; delivery_id: string }[];
  return {
    bots: ctx.store.must<Project>('projects', projectId).bots ?? [],
    paused,
  };
}

function userWrote(ctx: ControlContext, session: Session, quote: string): boolean {
  const turns = ctx.store
    .statement(
      `SELECT t.data, EXISTS (
         SELECT 1 FROM events q WHERE q.aggregate_id=t.id AND q.kind='turn.queued'
         AND q.causation_id IN (SELECT causation_id FROM events WHERE kind='session.ran_as_user')
       ) AS by_session
       FROM session_turns t WHERE t.data->>'$.session_id'=? ORDER BY t.rowid`,
    )
    .all(session.id)
    .map((row) => ({
      turn: JSON.parse(String(row.data)) as SessionTurn,
      bySession: Boolean(row.by_session),
    }))
    .slice(session.spawned_by || session.bot_id ? 1 : 0);
  if (
    turns.some(
      ({ turn, bySession }) =>
        turn.origin === undefined && !bySession && turn.input.includes(quote),
    )
  )
    return true;
  return (
    ctx.store
      .statement(
        `SELECT 1 FROM channel_messages WHERE data->>'$.project_id'=?
         AND data->>'$.author.kind'='user' AND instr(data->>'$.text', ?)>0 LIMIT 1`,
      )
      .get(session.project_id, quote) !== undefined
  );
}

export function requireAnswerSource(
  ctx: ControlContext,
  projectId: string,
  source: BotAnswerSource | undefined,
): BotAnswerSource {
  requireThat(
    source,
    'invalid_input',
    'A bot answers only with a source: a decision the user confirmed, or the words of the user quoted exactly',
  );
  if (source.kind === 'decision') {
    requireThat(
      current(ctx, projectId).some(
        (record) =>
          record.id === source.memory_id &&
          record.kind === 'decision' &&
          record.state === 'active' &&
          record.authority === 'user',
      ),
      'invalid_input',
      'Name a current decision the user confirmed in project memory',
    );
    return source;
  }
  const session = ctx.store.get<Session>('sessions', source.session_id);
  requireThat(
    session?.project_id === projectId &&
      source.quote.trim().length >= 12 &&
      userWrote(ctx, session, source.quote),
    'invalid_input',
    "Quote at least 12 characters of the user's words exactly from a message of theirs in that session or in the project channel",
  );
  return source;
}
