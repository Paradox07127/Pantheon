import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Bot, ChannelMessage, DeliveryView } from '@pantheon/protocol';
import { Dialog } from '../../apps/web/node_modules/@base-ui/react/dialog';
import { find, mount, nodes, text, unmountAll } from './web-hook-host.js';
import { zh, zhf } from './i18n-setup.js';
import { Menu, MenuItem } from '@/components/Menu';
import { pausedBots } from '@/data/project-channel';
import { clockDayText } from '@/lib/time-text';
import { Select } from '@/components/Select';
import {
  BotForm,
  BotList,
  Channel,
  ChannelComposer,
  ChannelDrawer,
} from '@/screens/project/Channel';

const mock = vi.hoisted(() => ({
  run: vi.fn(),
  reload: vi.fn(),
  messages: [] as ChannelMessage[],
  bots: [] as Bot[],
  deliveries: [] as DeliveryView[],
  events: [] as unknown[],
}));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/commands', () => ({ runCommand: mock.run }));
vi.mock('@/data/runtime-status', () => ({
  useRuntimeStatus: () => ({
    runtimes: ['claude', 'codex', 'gemini'],
    unavailable: { gemini: 'x' },
  }),
}));
vi.mock('@/data/board', () => ({
  useBoard: (select: (s: unknown) => unknown) => select({ events: mock.events }),
}));
vi.mock('@/data/project-read', async (actual) => ({
  ...(await actual<object>()),
  useProjectQuery: (
    method: string,
    _project: string,
    _valid: unknown,
    extra?: { delivery_id?: string },
  ) => ({
    read:
      method === 'project.channel'
        ? {
            messages: extra?.delivery_id
              ? mock.messages.filter((m) => m.thread?.delivery_id === extra.delivery_id)
              : mock.messages,
          }
        : method === 'project.bots'
          ? { bots: mock.bots }
          : mock.deliveries,
    stale: false,
    error: null,
    reload: mock.reload,
  }),
}));

const bot = (id: string, name: string, extra: Partial<Bot> = {}): Bot => ({
  id,
  name,
  capabilities: ['read', 'channel'],
  subscriptions: [],
  runtime: 'claude',
  ...extra,
});

const message = (id: string, extra: Partial<ChannelMessage> = {}): ChannelMessage => ({
  id,
  revision: 1,
  project_id: 'p',
  author: { kind: 'user' },
  text: `text of ${id}`,
  mentions: [],
  root_id: id,
  hop: 0,
  created_at: Date.UTC(2026, 0, 5, 9, 0),
  delivered_to: [],
  woken: [],
  ...extra,
});

const keyEvent = (key: string) => ({
  key,
  metaKey: false,
  ctrlKey: false,
  nativeEvent: { isComposing: false },
  preventDefault: vi.fn(),
  stopPropagation: vi.fn(),
});

beforeEach(() => {
  mock.run.mockReset().mockResolvedValue({ ok: true, value: { id: 'm' } });
  mock.reload.mockClear();
  mock.messages = [];
  mock.bots = [
    bot('lead', 'Coordinator', { default: true, capabilities: ['read', 'channel', 'assign'] }),
    bot('ship', 'Delivery'),
    bot('art', 'Designer'),
  ];
  mock.deliveries = [];
  mock.events = [];
});
afterEach(unmountAll);

it('lays the channel over the page in a drawer that closes on Escape or its button and hands focus back to the trigger', () => {
  const trigger = { current: null };
  const page = { current: null };
  const change = vi.fn();
  const drawer = mount(() =>
    ChannelDrawer({ open: true, onOpenChange: change, container: page, finalFocus: trigger }),
  );
  const root = find(drawer.value, (n) => n.type === Dialog.Root);
  expect(root.props.open).toBe(true);
  expect(root.props.modal).toBe(false);
  expect(find(drawer.value, (n) => n.type === Dialog.Portal).props.container).toBe(page);
  const popup = find(drawer.value, (n) => n.type === Dialog.Popup);
  expect(popup.props['aria-label']).toBe(zh('project.channel.title'));
  expect(popup.props.finalFocus).toBe(trigger);
  root.props.onOpenChange(false, { reason: 'escape-key' });
  expect(change).toHaveBeenCalledWith(false);
  const panel = mount(() => Channel({ projectId: 'p' }));
  expect(
    nodes(panel.value).some(
      (n) => n.type === Dialog.Close && n.props['aria-label'] === zh('project.channel.close'),
    ),
  ).toBe(true);
});

it('posts the message to the channel and empties the box', async () => {
  const posted = vi.fn();
  const h = mount(() => ChannelComposer({ projectId: 'p', bots: mock.bots, onPosted: posted }));
  const box = () =>
    find(
      h.value,
      (n) => n.type === 'textarea' && n.props['aria-label'] === zh('project.channel.message'),
    );
  box().props.onChange({ target: { value: 'Ship the parser', selectionStart: 15 } });
  h.render();
  find(
    h.value,
    (n) => n.type === 'button' && n.props['aria-label'] === zh('project.channel.send'),
  ).props.onClick();
  await h.flush();
  expect(mock.run).toHaveBeenCalledWith(
    'channel.post',
    { project_id: 'p', text: 'Ship the parser' },
    null,
  );
  expect(box().props.value).toBe('');
  expect(posted).toHaveBeenCalled();
});

it('completes a bot name after @ with the arrow keys and Enter', () => {
  const h = mount(() => ChannelComposer({ projectId: 'p', bots: mock.bots }));
  const box = () =>
    find(
      h.value,
      (n) => n.type === 'textarea' && n.props['aria-label'] === zh('project.channel.message'),
    );
  const listbox = () => nodes(h.value).find((n) => n.props.role === 'listbox');
  const options = () => nodes(listbox()).filter((n) => n.props.role === 'option');
  box().props.onChange({ target: { value: 'Ask @de', selectionStart: 7 } });
  h.render();
  expect(listbox()!.props['aria-label']).toBe(zh('project.channel.mentions'));
  expect(options().map(text)).toEqual(['Delivery', 'Designer']);
  box().props.onKeyDown(keyEvent('ArrowDown'));
  h.render();
  expect(options().map((n) => n.props['aria-selected'])).toEqual([false, true]);
  expect(box().props['aria-activedescendant']).toBe(options()[1]!.props.id);
  box().props.onKeyDown(keyEvent('Enter'));
  h.render();
  expect(box().props.value).toBe('Ask @Designer ');
  expect(listbox()).toBeUndefined();
  expect(mock.run).not.toHaveBeenCalled();
});

it('shows a progress card with the time it was last updated', () => {
  const updated = Date.UTC(2026, 0, 6, 15, 30);
  mock.messages = [
    message('card', {
      author: { kind: 'bot', bot_id: 'ship' },
      progress: true,
      updated_at: updated,
      thread: { delivery_id: 'd1' },
    }),
  ];
  const h = mount(() => Channel({ projectId: 'p' }));
  const card = find(h.value, (n) => n.type === 'li' && n.props.className === 'ch-prog');
  const time = find(card, (n) => n.type === 'time');
  expect(time.props.dateTime).toBe(new Date(updated).toISOString());
  expect(text(time)).toBe(clockDayText(updated, Date.now()));
  expect(text(card)).toContain('Delivery');
});

it('narrows the feed to a delivery thread from its tag and widens it again', () => {
  mock.deliveries = [{ delivery: { id: 'd1', title: 'Parser' } } as DeliveryView];
  mock.messages = [
    message('general'),
    message('threaded', { author: { kind: 'bot', bot_id: 'ship' }, thread: { delivery_id: 'd1' } }),
  ];
  const h = mount(() => Channel({ projectId: 'p' }));
  const items = () =>
    nodes(
      find(
        h.value,
        (n) => n.type === 'ol' && n.props['aria-label'] === zh('project.channel.messages'),
      ),
    ).filter((n) => n.type === 'li');
  const tag = () =>
    find(
      h.value,
      (n) =>
        n.type === 'button' &&
        n.props['aria-label'] === zhf('project.channel.thread', { title: 'Parser' }),
    );
  const composer = () => find(h.value, (n) => n.type === ChannelComposer);
  expect(items()).toHaveLength(2);
  expect(text(items()[0])).toContain(zh('project.channel.you'));
  expect(text(tag())).toBe('Parser');
  expect(tag().props['aria-pressed']).toBe(false);
  tag().props.onClick();
  h.render();
  expect(items().map((n) => n.key)).toEqual(['threaded']);
  expect(tag().props['aria-pressed']).toBe(true);
  expect(composer().props.deliveryId).toBe('d1');
  tag().props.onClick();
  h.render();
  expect(items()).toHaveLength(2);
  expect(composer().props.deliveryId).toBe(null);
});

it('offers no delete on the default bot and marks it and a paused bot', () => {
  const h = mount(() =>
    BotList({
      projectId: 'p',
      bots: mock.bots,
      paused: new Set(['ship']),
      sessions: null,
      reload: mock.reload,
    }),
  );
  expect(find(h.value, (n) => n.type === 'ul').props['aria-label']).toBe(
    zh('project.channel.bots'),
  );
  const row = (name: string) =>
    find(h.value, (n) => n.type === 'li' && n.props['aria-label'] === name);
  const items = (name: string) =>
    nodes(row(name))
      .filter((n) => n.type === MenuItem)
      .map(text);
  expect(items('Coordinator')).toEqual([zh('project.channel.bot.edit')]);
  expect(items('Delivery')).toEqual([
    zh('project.channel.bot.edit'),
    zh('project.channel.bot.remove'),
  ]);
  expect(text(row('Coordinator'))).toContain(zh('project.channel.bot.default'));
  expect(text(row('Delivery'))).not.toContain(zh('project.channel.bot.default'));
  expect(text(row('Delivery'))).toContain(zh('project.channel.bot.paused'));
  const menu = find(row('Delivery'), (n) => n.type === Menu);
  expect(menu.props.trigger.props['aria-label']).toBe(
    zhf('project.channel.bot.actions', { name: 'Delivery' }),
  );
});

it('counts a bot paused until a resume for the same delivery arrives', () => {
  const event = (kind: string, bot_id: string, delivery_id: string) => ({
    kind,
    project_id: 'p',
    payload: { bot_id, delivery_id },
  });
  const events = [
    event('channel.bot_paused', 'ship', 'd1'),
    event('channel.bot_paused', 'ship', 'd2'),
    event('channel.bot_paused', 'art', 'd1'),
    event('channel.bot_resumed', 'ship', 'd1'),
    event('channel.bot_resumed', 'art', 'd1'),
  ];
  expect(pausedBots(events as never, 'p')).toBe('ship');
  expect(pausedBots(events as never, 'other')).toBe('');
});

it('creates a bot on the runtime picked in the form, the first available one by default', async () => {
  const done = vi.fn();
  const h = mount(() => BotForm({ projectId: 'p', done }));
  const runtime = () =>
    find(
      h.value,
      (n) => n.type === Select && n.props['aria-label'] === zh('project.channel.bot.runtime'),
    );
  expect(runtime().props.value).toBe('claude');
  expect(runtime().props.options.map((o: { value: string }) => o.value)).toEqual([
    'claude',
    'codex',
  ]);
  runtime().props.onChange('codex');
  find(
    h.value,
    (n) => n.type === 'input' && n.props['aria-label'] === zh('project.channel.bot.name'),
  ).props.onChange({
    target: { value: 'Shipper' },
  });
  h.render();
  find(h.value, (n) => n.type === 'form').props.onSubmit({ preventDefault: vi.fn() });
  await h.flush();
  expect(mock.run).toHaveBeenCalledWith(
    'bot.create',
    { project_id: 'p', template: 'blank', name: 'Shipper', runtime: 'codex' },
    null,
  );
  expect(done).toHaveBeenCalledWith(true);
});
