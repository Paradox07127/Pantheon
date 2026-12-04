import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  id,
  type Approval,
  type ChannelMessage,
  type Principal,
  type Project,
  type Session,
} from '@pantheon/domain';
import { user } from '../helpers.js';
import { botSession, workbenchFixture } from './workbench-fixture.js';

function refusal(fn: () => unknown): { code?: string } {
  try {
    fn();
  } catch (error) {
    return error as { code?: string };
  }
  throw new Error('Expected the command to fail');
}

async function channelFixture() {
  const f = await workbenchFixture();
  const coordinator = botSession(f, ['read', 'channel', 'assign', 'answer'], 'Coordinator');
  const shipper = botSession(f, ['read', 'channel', 'dispatch', 'delivery', 'land'], 'Shipper');
  const triage = botSession(f, ['read', 'channel', 'delivery'], 'Triage');
  const project = f.store.must<Project>('projects', f.project.id);
  f.store.update<Project>(
    'projects',
    {
      ...project,
      bots: project.bots!.map((bot) =>
        bot.id === coordinator.bot.id ? { ...bot, default: true as const } : bot,
      ),
    },
    project.revision,
  );
  const post = (text: string, principal?: Principal) =>
    f.call<ChannelMessage>('channel.post', { project_id: f.project.id, text }, null, principal);
  const received = (session: Session) => f.turns(session.id).map((turn) => turn.input);
  return { f, coordinator, shipper, triage, post, received };
}

it('sends a user message that names no bot only to the coordinator bot', async () => {
  const { coordinator, shipper, triage, post, received } = await channelFixture();

  const message = post('What is left before the export ships?');

  expect(message).toMatchObject({
    author: { kind: 'user' },
    mentions: [],
    hop: 0,
    root_id: message.id,
    delivered_to: [coordinator.bot.id],
  });
  expect(received(coordinator.session)).toEqual([
    expect.stringContaining('from the user:\nWhat is left before the export ships?'),
  ]);
  expect(received(shipper.session)).toEqual([]);
  expect(received(triage.session)).toEqual([]);
});

it('sends a user message that names a bot only to that bot, whatever the case of the name', async () => {
  const { f, coordinator, shipper, triage, post, received } = await channelFixture();

  const message = post('@shipper land the export once the review passes');

  expect(message).toMatchObject({ mentions: [shipper.bot.id], delivered_to: [shipper.bot.id] });
  expect(received(shipper.session)).toEqual([
    expect.stringContaining('@shipper land the export once the review passes'),
  ]);
  expect(received(coordinator.session)).toEqual([]);
  expect(received(triage.session)).toEqual([]);
  expect(f.control.projectChannel(user, { project_id: f.project.id }).messages).toEqual([message]);
});

it('sends a bot message that names no bot to no other bot', async () => {
  const { coordinator, shipper, triage, post, received } = await channelFixture();

  const message = post('The export branch is ready for review.', shipper.principal);

  expect(message).toMatchObject({
    author: { kind: 'bot', bot_id: shipper.bot.id },
    hop: 1,
    delivered_to: [],
  });
  expect(received(coordinator.session)).toEqual([]);
  expect(received(triage.session)).toEqual([]);
});

it('stops forwarding between bots at the fourth hop and keeps the message marked truncated', async () => {
  const { coordinator, shipper, post, received } = await channelFixture();

  post('Who owns the export?');
  const hops = [
    post('@Shipper is the export yours?', coordinator.principal),
    post('@Coordinator it is not mine', shipper.principal),
    post('@Shipper then take it', coordinator.principal),
    post('@Coordinator I will not', shipper.principal),
  ];

  expect(hops.map((message) => [message.hop, message.delivered_to])).toEqual([
    [1, [shipper.bot.id]],
    [2, [coordinator.bot.id]],
    [3, [shipper.bot.id]],
    [4, []],
  ]);
  expect(hops[3]).toMatchObject({ truncated: true, root_id: hops[0]!.root_id });
  expect(received(coordinator.session).join('\n')).not.toContain('I will not');
  expect(received(shipper.session).join('\n')).toContain('then take it');
});

it('leaves a pending permission request pending when the user agrees in the channel', async () => {
  const { f, shipper, post } = await channelFixture();
  const approval = f.store.insert<Approval>('approvals', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    kind: 'permission',
    session_id: shipper.session.id,
    request_id: 'request-1',
    tool: 'Bash',
    command: 'pnpm publish',
    input_hash: 'hash-1',
    decider: 'user',
    state: 'pending',
    created_at: f.store.now(),
  });

  post('@Shipper 同意, approved, go ahead and publish');

  expect(f.store.must<Approval>('approvals', approval.id)).toEqual(approval);
  expect(
    f.store.db
      .prepare("SELECT count(*) AS n FROM events WHERE kind LIKE 'approval.%' AND aggregate_id=?")
      .get(approval.id),
  ).toEqual({ n: 0 });
});

it('gives the channel commands only to bots with the channel capability, not to a plain main agent', async () => {
  const { f, shipper } = await channelFixture();
  const plain = f.store.insert<Session>('sessions', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    runtime: f.adapter.name,
    state: 'open',
    turn_count: 0,
    conductor: true,
  });
  const principal: Principal = {
    id: `session:${plain.id}`,
    role: 'conductor',
    project_id: f.project.id,
    session_id: plain.id,
    expires_at: f.store.now() + 60000,
  };

  expect(f.control.sessionPrincipal(principal).allowed_tool_names).toBeUndefined();
  expect(
    refusal(() =>
      f.call('channel.post', { project_id: f.project.id, text: 'Hello' }, null, principal),
    ).code,
  ).toBe('permission_denied');
  expect(
    refusal(() => f.call('channel.read', { project_id: f.project.id }, null, principal)).code,
  ).toBe('permission_denied');
  expect(f.control.sessionPrincipal(shipper.principal).allowed_tool_names).toEqual(
    expect.arrayContaining(['channel.post', 'channel.read']),
  );
});

it('refuses a bot that posts in a project that is not its own', async () => {
  const { f, shipper } = await channelFixture();
  const other = await f.call<Promise<Project>>('project.open', {
    name: 'Other project',
    roots: [mkdtempSync(path.join(f.root, 'other-'))],
  });

  expect(
    refusal(() =>
      f.call('channel.post', { project_id: other.id, text: 'Hello' }, null, shipper.principal),
    ).code,
  ).toBe('permission_denied');
  expect(f.store.list('channel_messages')).toEqual([]);
});
