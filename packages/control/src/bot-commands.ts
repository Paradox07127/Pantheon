import {
  DomainError,
  id,
  requireThat,
  type Bot,
  type Principal,
  type Project,
  type Session,
} from '@pantheon/domain';
import { BOT_TEMPLATES, inputSchemas, prettifyError, type Command } from '@pantheon/protocol';
import { bindBotSession, freeBotName, saveBots } from './bots.js';
import {
  liveProject,
  userOnly,
  type ControlContext,
  type Handler,
  type Handlers,
  type Preparers,
} from './context.js';
import {
  checkWorktreeSession,
  openWorktreeSession,
  readSessionOpening,
} from './workbench-session-create.js';
import { stopWorktreeSession } from './workbench-session-stop.js';

type Input<T extends keyof typeof inputSchemas> = ReturnType<(typeof inputSchemas)[T]['parse']>;

function editable(ctx: ControlContext, p: Principal, c: Command, projectId: string): Project {
  userOnly(p);
  requireThat(!c.from_session_id, 'permission_denied', 'A direct user request is required');
  return liveProject(ctx, p, projectId, c.type);
}

function requireFreeName(project: Project, name: string, botId?: string): void {
  requireThat(
    freeBotName(project, name, botId),
    'invalid_input',
    `This project already has a bot named ${name}`,
  );
}

function withBaseCapabilities(capabilities: readonly Bot['capabilities'][number][]) {
  return [...new Set([...BOT_TEMPLATES.blank.capabilities, ...capabilities])];
}

function botSessionInput(input: Input<'bot.create'>) {
  const parsed = inputSchemas['session.create'].safeParse({
    project_id: input.project_id,
    workspace: 'worktree',
    purpose: 'conductor',
    ...(input.runtime !== undefined && { runtime: input.runtime }),
    ...(input.model !== undefined && { model: input.model }),
    input: [
      `You are ${input.name}, a bot of this project.${input.function ? ` ${input.function}` : ''}`,
      ...(input.instructions?.trim()
        ? [`The user's instructions for you, in their own words:\n\n${input.instructions}`]
        : []),
    ].join('\n\n'),
  });
  if (!parsed.success) throw new DomainError('invalid_input', prettifyError(parsed.error));
  return parsed.data;
}

function prepareBotCreate(ctx: ControlContext, p: Principal, c: Command): Promise<Handler> {
  const input = c.input as Input<'bot.create'>;
  const checked = (ctx: ControlContext) => {
    const project = editable(ctx, p, c, input.project_id);
    requireFreeName(project, input.name);
    return project;
  };
  checked(ctx);
  const sessionInput = botSessionInput(input);
  checkWorktreeSession(ctx, sessionInput);
  return readSessionOpening(ctx, sessionInput).then((opening) => (ctx) => {
    checked(ctx);
    const session = openWorktreeSession(ctx, sessionInput, c.command_id, opening);
    const template = BOT_TEMPLATES[input.template];
    const bot: Bot = {
      id: id(),
      name: input.name,
      ...(input.function && { function: input.function }),
      ...(input.instructions?.trim() && { instructions: input.instructions }),
      capabilities: withBaseCapabilities(input.capabilities ?? template.capabilities),
      subscriptions: [...new Set(input.subscriptions ?? template.subscriptions)],
      ...(input.wake && { wake: input.wake }),
      runtime: session.runtime,
      ...(session.requested_model !== undefined && { model: session.requested_model }),
      session_id: session.id,
    };
    bindBotSession(ctx, session.id, bot.id);
    const project = ctx.store.must<Project>('projects', input.project_id);
    saveBots(ctx, project, [...(project.bots ?? []), bot], 'bot.created', bot.id, c.command_id);
    return bot;
  });
}

function namedBot(project: Project, botId: string): Bot {
  const bot = project.bots?.find((each) => each.id === botId);
  requireThat(bot, 'not_found', 'Bot not found');
  return bot;
}

const updateBot: Handler = (ctx, p, c) => {
  const { project_id, bot_id, ...changes } = c.input as Input<'bot.update'>;
  const project = editable(ctx, p, c, project_id);
  const bot = namedBot(project, bot_id);
  if (changes.name !== undefined) requireFreeName(project, changes.name, bot_id);
  const merged: Record<string, unknown> = { ...bot, ...changes };
  if (changes.capabilities) merged.capabilities = withBaseCapabilities(changes.capabilities);
  if (changes.subscriptions) merged.subscriptions = [...new Set(changes.subscriptions)];
  if (changes.instructions !== undefined && !changes.instructions?.trim())
    merged.instructions = null;
  if (changes.function === '') merged.function = null;
  const next = Object.fromEntries(
    Object.entries(merged).filter(([, value]) => value !== null && value !== undefined),
  ) as unknown as Bot;
  saveBots(
    ctx,
    project,
    project.bots!.map((each) => (each.id === bot_id ? next : each)),
    'bot.updated',
    bot_id,
    c.command_id,
  );
  return next;
};

const removeBot: Handler = (ctx, p, c) => {
  const { project_id, bot_id } = c.input as Input<'bot.remove'>;
  const project = editable(ctx, p, c, project_id);
  const bot = namedBot(project, bot_id);
  requireThat(!bot.default, 'invalid_state', 'The default bot cannot be removed');
  const session = bot.session_id ? ctx.store.get<Session>('sessions', bot.session_id) : undefined;
  if (session?.workspace_id && !session.outcome && !session.stop_requested)
    stopWorktreeSession(ctx, session, { reason: 'Its bot was removed', by: 'user' }, c.command_id);
  saveBots(
    ctx,
    project,
    project.bots!.filter((each) => each.id !== bot_id),
    'bot.removed',
    bot_id,
    c.command_id,
  );
  return {};
};

export const botPreparers: Preparers = { 'bot.create': prepareBotCreate };

export const botHandlers: Handlers = { 'bot.update': updateBot, 'bot.remove': removeBot };
