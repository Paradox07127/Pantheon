import {
  id,
  requireThat,
  type Bot,
  type ChannelMessage,
  type ChannelSkip,
  type Delivery,
  type Principal,
  type Session,
} from '@pantheon/domain';
import { inputSchemas, type ProjectChannel } from '@pantheon/protocol';
import { userOrBot } from './bots.js';
import { liveProject, projectAccess, type ControlContext, type Handlers } from './context.js';
import { notifySession } from './session-wake.js';
import { projectOverBudget } from './workflow-policy.js';

const MAX_HOPS = 3;
const BATCH_MS = 30_000;
const DAY_MS = 86_400_000;
const READ_LIMIT = 200;
const DEFAULT_WAKE: NonNullable<Bot['wake']> = { max_turns_per_day: 12, min_interval_seconds: 60 };
const WORD = /[\p{L}\p{N}_]/u;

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

function lastDelivered(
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
       WHERE m.data->>'$.project_id'=? AND m.data->>'$.author.kind'='bot' AND w.value=?`,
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

function channelMessages(
  ctx: ControlContext,
  projectId: string,
  deliveryId?: string,
  after?: number,
): ProjectChannel {
  const rows = ctx.store
    .statement(
      `SELECT data FROM channel_messages
       WHERE data->>'$.project_id'=? AND data->>'$.created_at'>?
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

export const channelHandlers: Handlers = {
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
    const bots = project.bots ?? [];
    const messageId = id();
    const now = ctx.store.now();
    const mentions = mentioned(input.text, bots);
    const everyone = mentions.includes('everyone');
    const targets = author
      ? bots.filter((bot) => bot.id !== author.id && (everyone || mentions.includes(bot.id)))
      : bots.filter(
          (bot) => everyone || (mentions.length ? mentions.includes(bot.id) : bot.default),
        );
    const trigger = author && lastDelivered(ctx, project.id, author.id);
    const hop = author ? (trigger ? trigger.hop + 1 : 1) : 0;
    const truncated = hop > MAX_HOPS && targets.length > 0;
    const text = `[Pantheon] Channel message ${messageId} from ${author ? author.name : 'the user'}${input.delivery_id ? ` in the thread of delivery ${input.delivery_id}` : ''}:\n${input.text}`;
    const delivered_to: string[] = [],
      woken: string[] = [],
      skipped: NonNullable<ChannelMessage['skipped']> = [];
    for (const target of truncated ? [] : targets) {
      const outcome = deliver(ctx, project.id, target, text, !!author, now, c.command_id);
      if (outcome === 'joined' || outcome === 'woken') delivered_to.push(target.id);
      if (outcome === 'woken') woken.push(target.id);
      else if (outcome !== 'joined') skipped.push({ bot_id: target.id, reason: outcome });
    }
    const message: ChannelMessage = {
      id: messageId,
      revision: 1,
      project_id: project.id,
      author: author ? { kind: 'bot', bot_id: author.id } : { kind: 'user' },
      text: input.text,
      ...(input.delivery_id && { thread: { delivery_id: input.delivery_id } }),
      mentions,
      root_id: trigger ? trigger.root_id : messageId,
      hop,
      created_at: now,
      delivered_to,
      woken,
      ...(truncated && { truncated: true as const }),
      ...(skipped.length > 0 && { skipped }),
    };
    ctx.store.insert('channel_messages', message);
    ctx.store.event(
      'channel.posted',
      message,
      project.id,
      {
        message_id: message.id,
        author: message.author,
        delivered_to,
        hop,
        truncated,
        ...(skipped.length > 0 && { skipped }),
      },
      c.command_id,
    );
    return message;
  },
  'channel.read': (ctx, p, c) => {
    const input = inputSchemas['channel.read'].parse(c.input);
    liveProject(ctx, p, input.project_id, c.type);
    userOrBot(ctx, p, input.project_id, 'channel');
    return channelMessages(ctx, input.project_id, input.delivery_id, input.after);
  },
};
