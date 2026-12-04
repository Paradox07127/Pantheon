import { useMemo } from 'react';
import type { Bot, ChannelMessage, ProjectBots, ProjectChannel } from '@pantheon/protocol';
import { useProjectQuery } from './project-read';

export type { Bot, ChannelMessage };

const isChannel = (value: unknown): boolean =>
  Array.isArray((value as Partial<ProjectChannel> | null)?.messages);

const isBots = (value: unknown): boolean =>
  Array.isArray((value as Partial<ProjectBots> | null)?.bots) &&
  Array.isArray((value as Partial<ProjectBots> | null)?.paused);

const CHANNEL_KINDS: ReadonlySet<string> = new Set([
  'channel.posted',
  'channel.bot_paused',
  'channel.bot_resumed',
]);

const BOT_KINDS: ReadonlySet<string> = new Set([
  'bot.created',
  'bot.updated',
  'bot.removed',
  'channel.bot_paused',
  'channel.bot_resumed',
]);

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

export function usePausedBots(projectId: string | null): ReadonlySet<string> {
  const paused = useProjectBots(projectId).read?.paused;
  return useMemo(() => new Set(paused?.map((each) => each.bot_id)), [paused]);
}
