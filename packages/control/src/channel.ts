import {
  DomainError,
  id,
  requireThat,
  type Bot,
  type ChannelMessage,
  type Delivery,
  type Entity,
  type Principal,
  type Project,
  type Timer,
} from '@pantheon/domain';
import { inputSchemas, type Command, type ProjectChannel } from '@pantheon/protocol';
import { requireBotCapability, userOrBot } from './bots.js';
import {
  liveProject,
  projectAccess,
  revision,
  type ControlContext,
  type Handlers,
} from './context.js';
import type { InboxWake } from './delivery-inbox.js';
import { lastDelivered, postSystem, posted, route } from './session-wake.js';
import { cancelTimer, scheduleTimer, timerHandlers } from './timers.js';

const MAX_HOPS = 3;
const READ_LIMIT = 200;
const WORD = /[\p{L}\p{N}_]/u;
const STALL_WAKES = 3;
const HOUR_MS = 3_600_000;
const TOLD_PER_HOUR = 6;
const PENDING_FOLLOW_UPS = 10;
const FOLLOW_UP = 'bot.follow_up';

interface Stall extends Entity {
  project_id: string;
  bot_id: string;
  delivery_id: string;
  state: string;
  wakes: number;
  paused_at?: number;
}

type DeliveryProgress = InboxWake['progress'];

function mentioned(text: string, bots: Bot[]): string[] {
  const lower = text.toLowerCase();
  const names = bots
    .map((bot) => ({ id: bot.id, name: bot.name.trim().toLowerCase() }))
    .concat({ id: 'everyone', name: 'everyone' })
    .sort((a, b) => b.name.length - a.name.length);
  const found = new Set<string>();
  for (let at = lower.indexOf('@'); at !== -1; at = lower.indexOf('@', at + 1)) {
    if (at > 0 && WORD.test(lower[at - 1]!)) continue;
    const hit = names.find(
      ({ name }) => lower.startsWith(name, at + 1) && !WORD.test(lower[at + 1 + name.length] ?? ''),
    );
    if (hit) found.add(hit.id);
  }
  return [...found];
}

function saveStall(ctx: ControlContext, current: Stall | undefined, next: Stall): Stall {
  return current
    ? ctx.store.update('seen_cursors', next, current.revision)
    : ctx.store.insert('seen_cursors', next);
}

function resumed(ctx: ControlContext, stall: Stall, reason: 'user' | 'progress', cause: string) {
  ctx.store.event(
    'channel.bot_resumed',
    stall,
    stall.project_id,
    { bot_id: stall.bot_id, delivery_id: stall.delivery_id, reason },
    cause,
  );
}

function resumeThread(ctx: ControlContext, deliveryId: string, cause: string) {
  const rows = ctx.store
    .statement(
      `SELECT data FROM seen_cursors WHERE id GLOB 'channel-stall:*'
       AND data->>'$.delivery_id'=? AND data->>'$.paused_at' IS NOT NULL`,
    )
    .all(deliveryId) as { data: string }[];
  for (const row of rows) {
    const { paused_at, ...stall } = JSON.parse(row.data) as Stall;
    resumed(
      ctx,
      ctx.store.update('seen_cursors', { ...stall, wakes: 0 }, stall.revision),
      'user',
      cause,
    );
  }
}

function wakeDeliveryBot(
  ctx: ControlContext,
  delivery: Delivery,
  progress: DeliveryProgress,
  text: string,
  cause: string,
): ChannelMessage | undefined {
  const bots = ctx.store.must<Project>('projects', delivery.project_id).bots ?? [];
  const owner = bots.find((bot) => bot.id === delivery.owner_bot_id);
  if (owner && delivery.taken_over_at !== undefined) return;
  const target = owner ?? bots.find((bot) => bot.default);
  if (!target) return;
  const key = `channel-stall:${target.id}:${delivery.id}`;
  const stall = ctx.store.get<Stall>('seen_cursors', key);
  const state = JSON.stringify([progress.stage, progress.head_sha, progress.revision]);
  const same = stall?.state === state;
  if (same && stall.paused_at !== undefined) return;
  if (same && stall.wakes >= STALL_WAKES) {
    const head = progress.head_sha ? ` at ${progress.head_sha.slice(0, 7)}` : '';
    const message = postSystem(
      ctx,
      delivery.project_id,
      [],
      `${target.name} stopped on this delivery: it was woken ${STALL_WAKES} times and the delivery stayed in stage ${progress.stage}${head}. It waits for you; write in this thread to have it go on.`,
      cause,
      delivery.id,
    );
    const paused = ctx.store.update<Stall>(
      'seen_cursors',
      { ...stall, paused_at: message.created_at },
      stall.revision,
    );
    ctx.store.event(
      'channel.bot_paused',
      paused,
      delivery.project_id,
      { bot_id: target.id, delivery_id: delivery.id, message_id: message.id },
      cause,
    );
    return message;
  }
  const message = postSystem(ctx, delivery.project_id, [target], text, cause, delivery.id);
  if (message.delivered_to.length === 0) return message;
  const next = saveStall(ctx, stall, {
    id: key,
    revision: 1,
    project_id: delivery.project_id,
    bot_id: target.id,
    delivery_id: delivery.id,
    state,
    wakes: (same ? stall.wakes : 0) + (message.woken.includes(target.id) ? 1 : 0),
  });
  if (stall?.paused_at !== undefined) resumed(ctx, next, 'progress', cause);
  return message;
}

export function wakeInboxBots(ctx: ControlContext) {
  const rows = ctx.store
    .statement("SELECT data FROM seen_cursors WHERE id GLOB 'channel-inbox:*'")
    .all() as { data: string }[];
  for (const row of rows) {
    const pending = JSON.parse(row.data) as InboxWake;
    ctx.store.remove('seen_cursors', pending.id, pending.revision);
    const delivery = ctx.store.get<Delivery>('deliveries', pending.delivery_id);
    if (delivery)
      wakeDeliveryBot(
        ctx,
        delivery,
        pending.progress,
        pending.lines.join('\n'),
        `delivery-inbox:${delivery.id}`,
      );
  }
}

function progressCard(
  ctx: ControlContext,
  projectId: string,
  botId: string,
  deliveryId: string,
): ChannelMessage | undefined {
  const row = ctx.store
    .statement(
      `SELECT data FROM channel_messages
       WHERE data->>'$.project_id'=? AND data->>'$.thread.delivery_id'=?
         AND data->>'$.author.bot_id'=? AND data->>'$.progress'=1
       LIMIT 1`,
    )
    .get(projectId, deliveryId, botId) as { data: string } | undefined;
  return row && (JSON.parse(row.data) as ChannelMessage);
}

function channelMessages(
  ctx: ControlContext,
  projectId: string,
  deliveryId?: string,
  after?: number,
): ProjectChannel {
  const rows = ctx.store
    .statement(
      `SELECT data FROM channel_messages
       WHERE data->>'$.project_id'=? AND coalesce(data->>'$.updated_at',data->>'$.created_at')>?
         AND (? IS NULL OR data->>'$.thread.delivery_id'=?)
       ORDER BY data->>'$.created_at' DESC, rowid DESC LIMIT ?`,
    )
    .all(projectId, after ?? -1, deliveryId ?? null, deliveryId ?? null, READ_LIMIT) as {
    data: string;
  }[];
  return { messages: rows.reverse().map((row) => JSON.parse(row.data) as ChannelMessage) };
}

export function projectChannel(
  ctx: ControlContext,
  p: Principal,
  input: { project_id: string; delivery_id?: string; after?: number },
): ProjectChannel {
  projectAccess(ctx, p, input.project_id, 'project.channel');
  return channelMessages(ctx, input.project_id, input.delivery_id, input.after);
}

function channelBot(ctx: ControlContext, p: Principal, c: Command, projectId: string) {
  const project = liveProject(ctx, p, projectId, c.type);
  const bot = requireBotCapability(ctx, p, project.id, 'channel');
  requireThat(bot, 'permission_denied', 'A bot of this project only');
  return { project, bot };
}

function pendingFollowUps(ctx: ControlContext, projectId: string, botId: string): Timer[] {
  return ctx.store
    .list<Timer>('timers')
    .filter(
      (timer) =>
        timer.kind === FOLLOW_UP &&
        timer.project_id === projectId &&
        timer.subject_id === botId &&
        timer.state === 'pending',
    );
}

timerHandlers.set(FOLLOW_UP, (ctx, timer) => {
  const project = ctx.store.get<Project>('projects', timer.project_id);
  const bot = project?.bots?.find((each) => each.id === timer.subject_id);
  if (!project || !bot || project.removed_at !== undefined) return;
  postSystem(
    ctx,
    project.id,
    [bot],
    `${bot.name}, the follow-up ${timer.id} you set is due:\n${timer.note ?? ''}`,
    `timer:${timer.id}`,
    timer.delivery_id,
  );
});

export const channelHandlers: Handlers = {
  'bot.tell_user': (ctx, p, c) => {
    const input = inputSchemas['bot.tell_user'].parse(c.input);
    const { project, bot } = channelBot(ctx, p, c, input.project_id);
    const now = ctx.store.now();
    const told = ctx.store
      .statement(
        `SELECT count(*) AS count FROM channel_messages
         WHERE data->>'$.project_id'=? AND data->>'$.author.bot_id'=?
           AND data->>'$.told'=1 AND data->>'$.created_at'>?`,
      )
      .get(project.id, bot.id, now - HOUR_MS) as { count: number };
    if (Number(told.count) >= TOLD_PER_HOUR)
      throw new DomainError(
        'rate_limited',
        `A bot tells the user at most ${TOLD_PER_HOUR} things an hour; put the rest in one message later`,
      );
    const messageId = id();
    const message: ChannelMessage = {
      id: messageId,
      revision: 1,
      project_id: project.id,
      author: { kind: 'bot', bot_id: bot.id },
      text: input.text,
      mentions: [],
      root_id: messageId,
      hop: 0,
      created_at: now,
      delivered_to: [],
      woken: [],
      told: true,
    };
    ctx.store.insert('channel_messages', message);
    posted(ctx, message, c.command_id);
    ctx.store.event(
      'bot.told',
      message,
      project.id,
      { bot_id: bot.id, session_id: p.session_id, message_id: messageId, text: input.text },
      c.command_id,
    );
    return { message_id: messageId };
  },
  'bot.follow_up': (ctx, p, c) => {
    const input = inputSchemas['bot.follow_up'].parse(c.input);
    const { project, bot } = channelBot(ctx, p, c, input.project_id);
    if (input.delivery_id)
      requireThat(
        ctx.store.get<Delivery>('deliveries', input.delivery_id)?.project_id === project.id,
        'not_found',
        'Delivery not found',
      );
    requireThat(
      pendingFollowUps(ctx, project.id, bot.id).length < PENDING_FOLLOW_UPS,
      'resource_busy',
      `At most ${PENDING_FOLLOW_UPS} follow-ups of yours wait at once; cancel one with follow_up_cancel`,
    );
    const timer = scheduleTimer(ctx, {
      id: id(),
      kind: FOLLOW_UP,
      project_id: project.id,
      subject_id: bot.id,
      due_at: ctx.store.now() + input.after_minutes * 60_000,
      note: input.note,
      ...(input.delivery_id && { delivery_id: input.delivery_id }),
    });
    return { id: timer.id, due_at: timer.due_at };
  },
  'bot.follow_up.cancel': (ctx, p, c) => {
    const input = inputSchemas['bot.follow_up.cancel'].parse(c.input);
    const { project, bot } = channelBot(ctx, p, c, input.project_id);
    const timer = ctx.store.get<Timer>('timers', input.id);
    requireThat(
      timer?.kind === FOLLOW_UP && timer.project_id === project.id && timer.subject_id === bot.id,
      'not_found',
      'No follow-up of yours has this id',
    );
    requireThat(
      timer.state === 'pending',
      'invalid_state',
      'This follow-up already fired or was cancelled',
    );
    cancelTimer(ctx, timer.id);
    return { id: timer.id, state: 'cancelled' };
  },
  'channel.post': (ctx, p, c) => {
    const input = inputSchemas['channel.post'].parse(c.input);
    const project = liveProject(ctx, p, input.project_id, c.type);
    const author = userOrBot(ctx, p, project.id, 'channel');
    requireThat(
      author || !c.from_session_id,
      'permission_denied',
      'A direct user request is required',
    );
    if (input.delivery_id)
      requireThat(
        ctx.store.get<Delivery>('deliveries', input.delivery_id)?.project_id === project.id,
        'not_found',
        'Delivery not found',
      );
    requireThat(
      !input.progress || (author && input.delivery_id),
      'invalid_input',
      'Only a bot posts a progress card, in the thread of a delivery',
    );
    const bots = project.bots ?? [];
    const now = ctx.store.now();
    const mentions = mentioned(input.text, bots);
    if (!author && input.delivery_id) resumeThread(ctx, input.delivery_id, c.command_id);
    const card =
      input.progress && author && input.delivery_id
        ? progressCard(ctx, project.id, author.id, input.delivery_id)
        : undefined;
    if (card)
      return posted(
        ctx,
        ctx.store.update<ChannelMessage>(
          'channel_messages',
          { ...card, text: input.text, mentions, updated_at: now },
          card.revision,
        ),
        c.command_id,
      );
    const messageId = id();
    const everyone = mentions.includes('everyone');
    const targets = input.progress
      ? []
      : author
        ? bots.filter((bot) => bot.id !== author.id && (everyone || mentions.includes(bot.id)))
        : bots.filter(
            (bot) => everyone || (mentions.length ? mentions.includes(bot.id) : bot.default),
          );
    const trigger = author && lastDelivered(ctx, project.id, author.id);
    const hop = author ? (trigger ? trigger.hop + 1 : 1) : 0;
    const truncated = hop > MAX_HOPS && targets.length > 0;
    const text = `[Pantheon] Channel message ${messageId} from ${author ? author.name : 'the user'}${input.delivery_id ? ` in the thread of delivery ${input.delivery_id}` : ''}:\n${input.text}`;
    const message: ChannelMessage = {
      id: messageId,
      revision: 1,
      project_id: project.id,
      author: author ? { kind: 'bot', bot_id: author.id } : { kind: 'user' },
      text: input.text,
      ...(input.delivery_id && { thread: { delivery_id: input.delivery_id } }),
      ...(input.progress && { progress: true as const }),
      mentions,
      root_id: trigger ? trigger.root_id : messageId,
      hop,
      created_at: now,
      ...route(ctx, project.id, truncated ? [] : targets, text, !!author, now, c.command_id),
      ...(truncated && { truncated: true as const }),
    };
    ctx.store.insert('channel_messages', message);
    return posted(ctx, message, c.command_id);
  },
  'channel.read': (ctx, p, c) => {
    const input = inputSchemas['channel.read'].parse(c.input);
    liveProject(ctx, p, input.project_id, c.type);
    userOrBot(ctx, p, input.project_id, 'channel');
    return channelMessages(ctx, input.project_id, input.delivery_id, input.after);
  },
  'delivery.assign': (ctx, p, c) => {
    const input = inputSchemas['delivery.assign'].parse(c.input);
    const delivery = ctx.store.must<Delivery>('deliveries', input.delivery_id);
    const project = liveProject(ctx, p, delivery.project_id, c.type);
    const by = userOrBot(ctx, p, project.id, 'assign');
    requireThat(
      !c.from_session_id,
      'permission_denied',
      'Assigning work requires a direct user request.',
    );
    revision(ctx, c, delivery);
    requireThat(
      !by || delivery.taken_over_at === undefined,
      'permission_denied',
      'The user took this delivery over; only the user can give it to a bot now',
    );
    const target = project.bots?.find((bot) => bot.id === input.bot_id);
    requireThat(target, 'not_found', 'No bot of this project has this id');
    requireThat(
      !ctx.store
        .statement(
          "SELECT 1 FROM landings WHERE data->>'$.delivery_id'=? AND data->>'$.state'='landed' LIMIT 1",
        )
        .get(delivery.id),
      'invalid_state',
      'This delivery has landed',
    );
    const { taken_over_at: _takenOver, ...rest } = delivery;
    const next = ctx.store.update<Delivery>(
      'deliveries',
      { ...(by ? delivery : rest), owner_bot_id: target.id },
      delivery.revision,
    );
    ctx.store.event(
      'delivery.assigned',
      next,
      next.project_id,
      { delivery_id: next.id, bot_id: target.id, ...(by && { by_bot_id: by.id }) },
      c.command_id,
    );
    postSystem(
      ctx,
      next.project_id,
      [target],
      `${target.name}, ${by ? by.name : 'the user'} gave you delivery ${next.id}: ${next.title}. You own it now; read it with read_delivery and run it.`,
      c.command_id,
      next.id,
    );
    return next;
  },
};
