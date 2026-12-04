import { mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  id,
  type Approval,
  type Bot,
  type ChannelMessage,
  type Delivery,
  type DeliveryInboxDecision,
  type Principal,
  type Project,
  type Review,
  type Session,
} from '@pantheon/domain';
import { recordGateSignals } from '../../packages/control/dist/signals.js';
import { user } from '../helpers.js';
import { botSession, git, workbenchFixture } from './workbench-fixture.js';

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

type ChannelFixture = Awaited<ReturnType<typeof channelFixture>>;

function editBot(f: ChannelFixture['f'], botId: string, change: Partial<Bot>) {
  const project = f.store.must<Project>('projects', f.project.id);
  f.store.update<Project>(
    'projects',
    {
      ...project,
      bots: project.bots!.map((bot) => (bot.id === botId ? { ...bot, ...change } : bot)),
    },
    project.revision,
  );
}

function failGate(f: ChannelFixture['f'], name: string) {
  const result = {
    state: 'failed' as const,
    name,
    argv: ['check'],
    exit_code: 1,
    duration_ms: 1,
    timed_out: false,
    output: `Error: ${name} is broken`,
  };
  for (const source of ['landing-a', 'landing-b'])
    recordGateSignals(f.control['ctx'], f.project.id, source, undefined, [result]);
}

it('wakes the bots that subscribe to signals with a system message when a gate failure opens a signal', async () => {
  const { f, coordinator, triage, received } = await channelFixture();
  editBot(f, triage.bot.id, { subscriptions: ['signals'] });

  failGate(f, 'Compile');

  expect(received(triage.session)).toEqual([expect.stringContaining('Compile is broken')]);
  expect(received(coordinator.session)).toEqual([]);
  expect(f.control.projectChannel(user, { project_id: f.project.id }).messages).toMatchObject([
    { author: { kind: 'system' }, delivered_to: [triage.bot.id], woken: [triage.bot.id] },
  ]);
});

it('wakes the coordinator bot when no bot subscribes to signals', async () => {
  const { f, coordinator, triage, received } = await channelFixture();

  failGate(f, 'Compile');

  expect(received(coordinator.session)).toEqual([expect.stringContaining('Signal opened')]);
  expect(received(triage.session)).toEqual([]);
});

it('does not wake a subscribed bot past its daily wake limit and records the skip', async () => {
  const { f, triage, received } = await channelFixture();
  const noon = Date.UTC(2026, 3, 1, 12);
  const clock = vi.spyOn(f.store, 'now').mockReturnValue(noon);
  editBot(f, triage.bot.id, {
    subscriptions: ['signals'],
    wake: { max_turns_per_day: 1, min_interval_seconds: 5 },
  });

  failGate(f, 'Compile');
  clock.mockReturnValue(noon + 120_000);
  failGate(f, 'Lint');

  expect(received(triage.session)).toHaveLength(1);
  expect(
    f.control.projectChannel(user, { project_id: f.project.id }).messages.at(-1),
  ).toMatchObject({
    author: { kind: 'system' },
    delivered_to: [],
    woken: [],
    skipped: [{ bot_id: triage.bot.id, reason: 'wake_limit' }],
  });
});

it('wakes the bot a routine names instead of the resident', async () => {
  const { f, coordinator, triage, received } = await channelFixture();
  const save = (bot_id: string) =>
    f.call<{ routine_id: string }>('project.routine.save', {
      project_id: f.project.id,
      routine: {
        name: 'Flaky tests',
        prompt: 'Look for flaky tests',
        enabled: true,
        every_minutes: 30,
        bot_id,
      },
    });
  expect(refusal(() => save('missing-bot')).code).toBe('not_found');
  const { routine_id } = save(triage.bot.id);

  f.call('project.routine.run', { project_id: f.project.id, routine_id });

  expect(received(triage.session)).toEqual([expect.stringContaining('Look for flaky tests')]);
  expect(received(coordinator.session)).toEqual([]);
  expect(f.store.kindEvents(f.project.id, ['routine.ran']).map((e) => e.payload)).toEqual([
    { routine_id, outcome: 'woken' },
  ]);
  expect(f.control.projectRoutines(user, f.project.id).routines).toMatchObject([
    { id: routine_id, bot_id: triage.bot.id, state: 'active' },
  ]);
});

it('updates the progress card of a bot in a delivery thread in place', async () => {
  const { f, shipper, coordinator, received } = await channelFixture();
  const delivery = f.store.insert<Delivery>('deliveries', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    root: f.source,
    branch: 'work',
    target_branch: 'main',
    title: 'Ship the export',
    writer: f.adapter.name,
    reviewer: f.adapter.name,
    created_at: f.store.now(),
    owner_bot_id: shipper.bot.id,
  });
  const progress = (text: string) =>
    f.call<ChannelMessage>(
      'channel.post',
      { project_id: f.project.id, delivery_id: delivery.id, text, progress: true },
      null,
      shipper.principal,
    );

  const first = progress('Writing the export');
  const second = progress('Waiting for the review');

  expect(second).toMatchObject({
    id: first.id,
    text: 'Waiting for the review',
    progress: true,
    updated_at: expect.any(Number),
  });
  expect(
    f.control.projectChannel(user, { project_id: f.project.id, delivery_id: delivery.id }).messages,
  ).toEqual([second]);
  expect(received(coordinator.session)).toEqual([]);
  expect(
    refusal(() =>
      f.call('channel.post', { project_id: f.project.id, text: 'Hello', progress: true }),
    ).code,
  ).toBe('invalid_input');
});

async function deliveryFixture({ inbox = true, owned = true } = {}) {
  const c = await channelFixture();
  const { f, shipper } = c;
  editBot(f, shipper.bot.id, { wake: { max_turns_per_day: 12, min_interval_seconds: 5 } });
  git(f.source, 'config', 'user.name', 'Source User');
  git(f.source, 'config', 'user.email', 'source@example.invalid');
  git(f.source, 'branch', 'work');
  f.control.adapters.set('second-runtime', f.adapter);
  const delivery = await f.call<Promise<Delivery>>(
    'delivery.create',
    {
      project_id: f.project.id,
      root: f.source,
      branch: 'work',
      target_branch: 'main',
      writer: f.adapter.name,
      reviewer: 'second-runtime',
      title: 'Ship the export',
    },
    null,
    owned ? shipper.principal : user,
  );
  const base = git(f.source, 'rev-parse', 'main');
  git(f.source, 'switch', '--quiet', 'work');
  writeFileSync(path.join(f.source, 'export.txt'), 'export\n');
  git(f.source, 'add', '--', 'export.txt');
  git(f.source, 'commit', '--quiet', '-m', 'Add the export');
  const head = git(f.source, 'rev-parse', 'HEAD');
  git(f.source, 'switch', '--quiet', 'main');
  if (inbox)
    f.call('delivery.coordinator.set', {
      project_id: f.project.id,
      name: 'Inbox',
      delivery_ids: null,
    });
  let round = 0;
  const failReview = async (tick = true) => {
    round++;
    f.store.insert<Review>('reviews', {
      id: id(),
      revision: 1,
      project_id: f.project.id,
      delivery_id: delivery.id,
      range: { source: f.source, from_sha: base, to_sha: head },
      refs: { base: 'main', head: 'work' },
      round,
      runtimes: [delivery.reviewer],
      verdicts: [{ runtime: delivery.reviewer, verdict: 'fail', summary: 'Broken', at: round }],
      started_at: round,
      ended_at: round,
      state: 'completed',
      findings: [],
      session_ids: [],
    });
    if (tick) await f.control.tick();
  };
  const thread = () =>
    f.control.projectChannel(user, { project_id: f.project.id, delivery_id: delivery.id }).messages;
  return { ...c, delivery, failReview, thread };
}

it('wakes the owner bot when its delivery has a new decision and not once the user took it over', async () => {
  const { f, coordinator, shipper, delivery, failReview, thread, received } =
    await deliveryFixture();

  await failReview();

  expect(received(shipper.session)).toEqual([expect.stringContaining('review_failed')]);
  expect(thread()).toMatchObject([
    {
      author: { kind: 'system' },
      thread: { delivery_id: delivery.id },
      delivered_to: [shipper.bot.id],
    },
  ]);

  const current = f.store.must<Delivery>('deliveries', delivery.id);
  f.store.update<Delivery>(
    'deliveries',
    { ...current, taken_over_at: f.store.now() },
    current.revision,
  );
  await failReview();

  expect(received(shipper.session)).toHaveLength(1);
  expect(received(coordinator.session)).toEqual([]);
  expect(thread()).toHaveLength(1);
});

const decisions = (f: ChannelFixture['f'], deliveryId: string) =>
  f.store
    .list<DeliveryInboxDecision>('delivery_inbox_decisions')
    .filter((row) => row.delivery_id === deliveryId);

it('wakes the owner bot when its delivery has a new decision in a project with no inbox coordinator', async () => {
  const { f, coordinator, shipper, delivery, failReview, thread, received } = await deliveryFixture(
    { inbox: false },
  );

  await failReview();

  expect(decisions(f, delivery.id).map((row) => row.kind)).toContain('review_failed');
  expect(received(shipper.session)).toEqual([expect.stringContaining('review_failed')]);
  expect(received(coordinator.session)).toEqual([]);
  expect(thread()).toMatchObject([{ author: { kind: 'system' }, delivered_to: [shipper.bot.id] }]);
});

it('keeps the pending decision of an owned delivery when the user narrows the inbox scope before it is processed', async () => {
  const { f, shipper, delivery, failReview, received } = await deliveryFixture({ inbox: false });

  const { owner_bot_id: _owner, ...unowned } = delivery;
  const other = f.store.insert<Delivery>('deliveries', {
    ...unowned,
    id: id(),
    revision: 1,
    branch: 'other',
  });
  await failReview(false);
  f.call('delivery.coordinator.set', {
    project_id: f.project.id,
    name: 'Inbox',
    delivery_ids: [other.id],
  });
  await f.control.tick();

  expect(decisions(f, delivery.id).map((row) => row.kind)).toContain('review_failed');
  expect(received(shipper.session)).toEqual([expect.stringContaining('review_failed')]);
});

it('records no decision for a delivery with no owner bot in a project with no inbox coordinator', async () => {
  const { f, coordinator, shipper, delivery, failReview, thread, received } = await deliveryFixture(
    { inbox: false, owned: false },
  );

  await failReview();

  expect(decisions(f, delivery.id)).toEqual([]);
  expect(received(shipper.session)).toEqual([]);
  expect(received(coordinator.session)).toEqual([]);
  expect(thread()).toEqual([]);
});

it('stops waking the owner bot after three wakes without progress and resumes once the user writes in the thread', async () => {
  const { f, shipper, delivery, failReview: failNow, thread, received } = await deliveryFixture();
  const events = (kind: string) => f.store.kindEvents(f.project.id, [kind]);
  let skew = 0;
  vi.spyOn(f.store, 'now').mockImplementation(() => Date.now() + skew);
  const failReview = () => {
    skew += 61_000;
    return failNow();
  };

  for (let n = 0; n < 4; n++) await failReview();

  expect(received(shipper.session).join('\n').split('review_failed')).toHaveLength(4);
  expect(thread().at(-1)).toMatchObject({
    author: { kind: 'system' },
    delivered_to: [],
    text: expect.stringContaining('write in this thread'),
  });
  expect(events('channel.bot_paused')).toMatchObject([
    { payload: { bot_id: shipper.bot.id, delivery_id: delivery.id } },
  ]);
  const paused = thread().length;
  await failReview();
  expect(thread()).toHaveLength(paused);

  f.call('channel.post', {
    project_id: f.project.id,
    delivery_id: delivery.id,
    text: 'Try a smaller export first',
  });
  expect(events('channel.bot_resumed')).toMatchObject([
    { payload: { bot_id: shipper.bot.id, delivery_id: delivery.id, reason: 'user' } },
  ]);
  await failReview();

  expect(thread().at(-1)).toMatchObject({
    author: { kind: 'system' },
    delivered_to: [shipper.bot.id],
  });
});
