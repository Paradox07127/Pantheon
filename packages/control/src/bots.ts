import {
  id,
  requireThat,
  type Bot,
  type BotCapability,
  type Principal,
  type Project,
  type Session,
} from '@pantheon/domain';
import { BOT_TEMPLATES, type ProjectBots } from '@pantheon/protocol';
import { projectAccess, sessionBot, type ControlContext } from './context.js';

export function requireBotCapability(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
  capability: BotCapability,
): Bot | undefined {
  const session = p.session_id ? ctx.store.get<Session>('sessions', p.session_id) : undefined;
  if (!session?.bot_id) return;
  const bot = sessionBot(ctx, session);
  requireThat(
    bot && session.project_id === projectId && p.project_id === projectId,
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

export function directs(
  ctx: ControlContext,
  p: Pick<Principal, 'session_id'>,
  target: Session,
): boolean {
  if (!p.session_id) return false;
  if (target.spawned_by?.session_id === p.session_id) return true;
  if (!target.owner_bot_id) return false;
  const caller = ctx.store.get<Session>('sessions', p.session_id);
  const bot = caller && sessionBot(ctx, caller);
  return !!bot && caller.project_id === target.project_id && target.owner_bot_id === bot.id;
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
): void {
  const session = ctx.store.must<Session>('sessions', sessionId);
  ctx.store.update<Session>('sessions', { ...session, bot_id: botId }, session.revision);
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
  if (current?.session_id && current.session_id !== session.id) {
    const previous = ctx.store.get<Session>('sessions', current.session_id);
    if (previous?.bot_id === current.id) bindBotSession(ctx, previous.id, undefined);
  }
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
  return { bots: ctx.store.must<Project>('projects', projectId).bots ?? [] };
}
