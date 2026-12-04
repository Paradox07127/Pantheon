import type { Bot, ChannelMessage, ProjectBots, ProjectChannel } from '@pantheon/protocol';
import { useBoard } from './board';
import { useProjectQuery } from './project-read';
import type { DaemonEvent } from './sync';

export type { Bot, ChannelMessage };

const isChannel = (value: unknown): boolean =>
  Array.isArray((value as Partial<ProjectChannel> | null)?.messages);

const isBots = (value: unknown): boolean =>
  Array.isArray((value as Partial<ProjectBots> | null)?.bots);

const CHANNEL_KINDS: ReadonlySet<string> = new Set([
  'channel.posted',
  'channel.bot_paused',
  'channel.bot_resumed',
]);

const BOT_KINDS: ReadonlySet<string> = new Set(['bot.created', 'bot.updated', 'bot.removed']);

export function useProjectChannel(projectId: string | null, deliveryId?: string) {
  const extra = deliveryId ? { delivery_id: deliveryId } : undefined;
  return useProjectQuery<ProjectChannel>('project.channel', projectId, isChannel, extra, {
    kinds: CHANNEL_KINDS,
  });
}

export function useProjectBots(projectId: string | null) {
  return useProjectQuery<ProjectBots>('project.bots', projectId, isBots, undefined, {
    kinds: BOT_KINDS,
  });
}

export function pausedBots(events: readonly DaemonEvent[], projectId: string | null): string {
  const paused = new Map<string, string>();
  for (const event of events) {
    if (event.project_id !== projectId) continue;
    if (event.kind !== 'channel.bot_paused' && event.kind !== 'channel.bot_resumed') continue;
    const payload = event.payload as { bot_id?: unknown; delivery_id?: unknown } | null;
    if (typeof payload?.bot_id !== 'string') continue;
    const key = `${payload.bot_id} ${String(payload.delivery_id)}`;
    if (event.kind === 'channel.bot_paused') paused.set(key, payload.bot_id);
    else paused.delete(key);
  }
  return [...new Set(paused.values())].sort().join(' ');
}

export function usePausedBots(projectId: string | null): ReadonlySet<string> {
  const ids = useBoard((s) => pausedBots(s.events, projectId));
  return new Set(ids ? ids.split(' ') : []);
}
