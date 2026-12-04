import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  id,
  type Bot,
  type ChannelMessage,
  type Delivery,
  type MemoryRecord,
  type Principal,
  type Project,
  type Session,
  type SessionTurn,
  type Workspace,
} from '@pantheon/domain';
import { command } from '@pantheon/protocol';
import { requireBotCapability } from '../../packages/control/dist/bots.js';
import { wakeInboxBots } from '../../packages/control/dist/channel.js';
import { afterSpawnedTurn } from '../../packages/control/dist/conductor.js';
import { botToolNames, type ControlContext } from '../../packages/control/dist/context.js';
import { queueTurn } from '../../packages/control/dist/session-wake.js';
import { eventually, settle, user } from '../helpers.js';
import { botSession, git, workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

const ctxOf = (f: Fixture) => (f.control as unknown as { ctx: ControlContext }).ctx;
const row = (f: Fixture, sessionId: string) => f.store.must<Session>('sessions', sessionId);
const bots = (f: Fixture) => f.store.must<Project>('projects', f.project.id).bots ?? [];

const principalOf = (f: Fixture, sessionId: string): Principal => ({
  id: `session:${sessionId}`,
  role: 'conductor',
  project_id: f.project.id,
  session_id: sessionId,
  expires_at: f.store.now() + 60000,
});

function refusal(fn: () => unknown): { code?: string; message?: string } {
  try {
    fn();
  } catch (error) {
    return error as { code?: string; message?: string };
  }
  throw new Error('Expected the command to fail');
}

async function createBot(f: Fixture, input: Record<string, unknown>) {
  const bot = await f.call<Promise<Bot>>('bot.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    ...input,
  });
  await settle(f, row(f, bot.session_id!));
  return bot;
}

function conductorRow(f: Fixture, projectId = f.project.id) {
  return f.store.insert<Session>('sessions', {
    id: id(),
    revision: 1,
    project_id: projectId,
    runtime: f.adapter.name,
    state: 'open',
    turn_count: 0,
    conductor: true,
  });
}

it('creates a bot on its own main agent session from a template, edits it and removes it', async () => {
  const f = await workbenchFixture();

  const triage = await createBot(f, {
    template: 'triage',
    name: 'Triage',
    function: 'Turns failed checks into delivery drafts.',
  });

  expect(triage).toMatchObject({
    name: 'Triage',
    function: 'Turns failed checks into delivery drafts.',
    capabilities: ['read', 'channel', 'delivery'],
    subscriptions: ['signals'],
    runtime: f.adapter.name,
  });
  expect(triage).not.toHaveProperty('default');
  expect(row(f, triage.session_id!)).toMatchObject({
    conductor: true,
    bot_id: triage.id,
    title: 'Triage',
  });
  expect(f.control.projectBots(user, f.project.id).bots).toEqual([triage]);
  expect(
    refusal(() =>
      f.call('bot.create', { project_id: f.project.id, template: 'blank', name: ' triage ' }),
    ).code,
  ).toBe('invalid_input');

  const shipper = await createBot(f, {
    template: 'blank',
    name: 'Shipper',
    capabilities: ['dispatch'],
  });
  expect(shipper.capabilities).toEqual(['read', 'channel', 'dispatch']);

  const updated = f.call<Bot>('bot.update', {
    project_id: f.project.id,
    bot_id: triage.id,
    name: 'Signals',
    function: null,
    capabilities: ['read', 'channel', 'delivery', 'dispatch'],
  });
  expect(updated).toEqual({
    ...triage,
    name: 'Signals',
    function: undefined,
    capabilities: ['read', 'channel', 'delivery', 'dispatch'],
  });
  expect(bots(f)).toEqual([updated, shipper]);
  expect(
    refusal(() =>
      f.call('bot.update', { project_id: f.project.id, bot_id: shipper.id, name: 'signals' }),
    ).code,
  ).toBe('invalid_input');

  expect(f.call('bot.remove', { project_id: f.project.id, bot_id: triage.id })).toEqual({});
  expect(bots(f).map((bot) => bot.id)).toEqual([shipper.id]);
  expect(row(f, triage.session_id!)).toMatchObject({
    bot_id: triage.id,
    stop_requested: expect.objectContaining({ by: 'user' }),
  });
  expect(
    refusal(() =>
      requireBotCapability(ctxOf(f), principalOf(f, triage.session_id!), f.project.id, 'read'),
    ).code,
  ).toBe('permission_denied');
});

it('takes bot commands only from the direct user', async () => {
  const f = await workbenchFixture();
  const bot = await createBot(f, { template: 'coordinator', name: 'Coordinator' });
  const remove = { project_id: f.project.id, bot_id: bot.id };

  expect(
    refusal(() => f.call('bot.remove', remove, null, principalOf(f, bot.session_id!))).code,
  ).toBe('permission_denied');
  expect(
    refusal(() =>
      f.control.execute(
        user,
        command(user.id, 'bot.remove', remove, null, undefined, bot.session_id!),
      ),
    ).code,
  ).toBe('permission_denied');
  expect(bots(f)).toHaveLength(1);
});

it('keeps one default coordinator bot on the resident session and refuses to remove it', async () => {
  const f = await workbenchFixture();
  const first = conductorRow(f);
  const second = conductorRow(f);
  const setResident = (session_id: string) =>
    f.call('project.resident.set', { project_id: f.project.id, session_id });

  setResident(first.id);
  const [coordinator] = bots(f);
  expect(bots(f)).toEqual([
    expect.objectContaining({
      default: true,
      session_id: first.id,
      capabilities: ['read', 'channel', 'assign', 'answer'],
      subscriptions: [],
    }),
  ]);
  expect(row(f, first.id).bot_id).toBe(coordinator!.id);

  setResident(second.id);
  expect(bots(f)).toEqual([{ ...coordinator, session_id: second.id }]);
  expect(row(f, second.id).bot_id).toBe(coordinator!.id);
  expect(row(f, first.id).bot_id).toBe(coordinator!.id);
  expect(
    refusal(() => requireBotCapability(ctxOf(f), principalOf(f, first.id), f.project.id, 'read'))
      .code,
  ).toBe('permission_denied');
  expect(botToolNames(ctxOf(f), row(f, first.id))).not.toContain('conductor.answer');
  expect(botToolNames(ctxOf(f), row(f, second.id))).toContain('conductor.answer');

  expect(
    refusal(() => f.call('bot.remove', { project_id: f.project.id, bot_id: coordinator!.id })).code,
  ).toBe('invalid_state');
  expect(bots(f)).toHaveLength(1);
});

it('adds a default coordinator bot to a project that has a resident but no bots when it opens', async () => {
  const f = await workbenchFixture();
  const resident = conductorRow(f);
  const project = f.store.must<Project>('projects', f.project.id);
  f.store.update<Project>(
    'projects',
    { ...project, resident: { session_id: resident.id, since: f.store.now() } },
    project.revision,
  );

  await f.restart();
  await f.restart();

  expect(bots(f)).toEqual([
    expect.objectContaining({ default: true, session_id: resident.id, name: 'Coordinator' }),
  ]);
  expect(row(f, resident.id).bot_id).toBe(bots(f)[0]!.id);
  expect(f.store.must<Project>('projects', f.project.id).resident?.session_id).toBe(resident.id);
});

it('refuses a bot in a project that is not its own, even on a session that names it as owner', async () => {
  const f = await workbenchFixture();
  const bot = await createBot(f, { template: 'delivery', name: 'Shipper' });
  const other = await f.call<Promise<Project>>('project.open', {
    name: 'Other project',
    roots: [mkdtempSync(path.join(f.root, 'other-'))],
  });
  const foreign = f.store.insert<Session>('sessions', {
    id: id(),
    revision: 1,
    project_id: other.id,
    runtime: f.adapter.name,
    state: 'open',
    turn_count: 0,
    owner_bot_id: bot.id,
  });
  const caller = principalOf(f, bot.session_id!);

  expect(refusal(() => requireBotCapability(ctxOf(f), caller, other.id, 'read')).code).toBe(
    'permission_denied',
  );
  expect(
    refusal(() =>
      f.call('conductor.message', { session_id: foreign.id, text: 'Add the tests' }, null, caller),
    ).code,
  ).toBe('permission_denied');
  expect(requireBotCapability(ctxOf(f), caller, f.project.id, 'dispatch')).toEqual(bot);
});

it('lets only a bot with the answer capability answer requests of the sessions it owns', async () => {
  const f = await workbenchFixture();
  const dispatcher = botSession(f, ['read', 'channel', 'dispatch']);
  const answerer = botSession(f, ['read', 'channel', 'dispatch', 'answer'], 'Answerer');
  const owned = f.store.insert<Session>('sessions', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    runtime: f.adapter.name,
    state: 'open',
    turn_count: 0,
    owner_bot_id: dispatcher.bot.id,
  });
  const answer = { session_id: owned.id, approval_id: 'missing', decision: 'reject', reason: 'No' };

  expect(refusal(() => f.call('conductor.answer', answer, null, dispatcher.principal)).code).toBe(
    'permission_denied',
  );
  expect(botToolNames(ctxOf(f), row(f, dispatcher.session.id))).not.toContain('conductor.answer');
  expect(botToolNames(ctxOf(f), row(f, answerer.session.id))).toContain('conductor.answer');
});

const payloads = (f: Fixture, kind: string) =>
  (
    f.store.db.prepare('SELECT payload FROM events WHERE kind=? ORDER BY sequence').all(kind) as {
      payload: string;
    }[]
  ).map((row) => JSON.parse(row.payload) as Record<string, unknown>);

function nearContextLimit(f: Fixture, sessionId: string) {
  const session = row(f, sessionId);
  f.store.update<Session>(
    'sessions',
    {
      ...session,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        context_tokens: 160_000,
        context_window: 200_000,
      },
      auto_compact_at_tokens: 190_000,
    },
    session.revision,
  );
}

function ownedWriter(f: Fixture, botId: string, spawnerId: string) {
  const writer = f.store.insert<Session>('sessions', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    runtime: f.adapter.name,
    title: 'Export writer',
    state: 'open',
    turn_count: 1,
    spawned_by: { session_id: spawnerId },
    owner_bot_id: botId,
  });
  const turn = f.store.insert<SessionTurn>('session_turns', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    session_id: writer.id,
    state: 'completed',
    kind: 'send',
    delivery: 'delivered',
    input: 'Write the export',
  });
  f.store.event('agent.message.delta', writer, f.project.id, {
    turn_id: turn.id,
    text: 'The export is written.',
  });
  return { writer, turn };
}

it('moves a bot near its context limit to a new session that starts from its handoff note', async () => {
  const f = await workbenchFixture();
  const bot = await createBot(f, { template: 'delivery', name: 'Shipper' });
  const old = bot.session_id!;
  nearContextLimit(f, old);

  afterSpawnedTurn(ctxOf(f), old);
  expect(f.turns(old).at(-1)!.input).toContain('handoff note');
  await eventually(
    () => bots(f)[0]!.session_id !== old,
    () => f.control.tick(),
  );

  const next = bots(f)[0]!.session_id!;
  expect(bots(f)).toEqual([{ ...bot, session_id: next }]);
  expect(row(f, next)).toMatchObject({ conductor: true, bot_id: bot.id, title: bot.name });
  expect(row(f, old)).toMatchObject({
    bot_id: bot.id,
    stop_requested: expect.objectContaining({ by: 'user' }),
  });
  const note = f.store
    .list<MemoryRecord>('memory_records')
    .find((record) => record.key === `bot/${bot.id}/handoff`)!;
  expect(note).toMatchObject({ kind: 'note', state: 'active', author_session_id: old });
  expect(f.turns(next)[0]!.input).toContain(`bot/${bot.id}/handoff`);
  expect(f.turns(next)[0]!.input).toContain('fixture completed');
  expect(payloads(f, 'bot.rotated')).toEqual([
    { bot_id: bot.id, from_session_id: old, session_id: next, memory_id: note.id },
  ]);
  expect(
    refusal(() =>
      f.call(
        'channel.post',
        { project_id: f.project.id, text: 'Hello' },
        null,
        principalOf(f, old),
      ),
    ).code,
  ).toBe('permission_denied');

  await settle(f, row(f, next));
  const { writer, turn } = ownedWriter(f, bot.id, old);
  afterSpawnedTurn(ctxOf(f), writer.id);
  expect(payloads(f, 'session.spawner_notified')).toContainEqual({
    turn_id: turn.id,
    session_id: next,
  });
  expect(f.turns(next).at(-1)!.input).toContain('Export writer');
  expect(row(f, writer.id).owner_bot_id).toBe(bot.id);
});

it('keeps a bot in its session near the context limit while the project budget is spent', async () => {
  const f = await workbenchFixture();
  const bot = await createBot(f, { template: 'delivery', name: 'Shipper' });
  const old = bot.session_id!;
  f.call('workflow.policy.set', { project_id: f.project.id, project_budget: { input_tokens: 10 } });
  const spent = f.store.insert<SessionTurn>('session_turns', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    session_id: old,
    state: 'completed',
    kind: 'send',
    delivery: 'delivered',
    input: 'Spend the budget',
    usage: { input_tokens: 10, output_tokens: 0 },
  });
  f.store.event('turn.completed', spent, f.project.id, {});
  nearContextLimit(f, old);
  const turns = f.turns(old).length;

  afterSpawnedTurn(ctxOf(f), old);
  afterSpawnedTurn(ctxOf(f), old);

  expect(bots(f)).toEqual([bot]);
  expect(f.turns(old)).toHaveLength(turns);
  expect(row(f, old).stop_requested).toBeUndefined();
  expect(payloads(f, 'bot.rotated')).toEqual([]);
  expect(f.store.list<ChannelMessage>('channel_messages')).toEqual([
    expect.objectContaining({
      author: { kind: 'system' },
      text: expect.stringContaining('budget is spent'),
    }),
  ]);
});

async function rotationsAfter(f: Fixture, run: () => unknown) {
  const { completions } = ctxOf(f),
    running = new Set(completions);
  await run();
  await Promise.all([...completions].filter((each) => !running.has(each)));
}

it.each([
  ['an uncommitted file', (folder: string) => writeFileSync(path.join(folder, 'draft.txt'), 'x\n')],
  [
    'a commit it has not landed',
    (folder: string) => {
      writeFileSync(path.join(folder, 'draft.txt'), 'x\n');
      git(folder, 'add', 'draft.txt');
      git(folder, 'commit', '--quiet', '-m', 'Draft the export');
    },
  ],
])(
  'keeps a bot in its session near the context limit while its worktree holds %s',
  async (_, change) => {
    const f = await workbenchFixture();
    const bot = await createBot(f, { template: 'delivery', name: 'Shipper' });
    const old = bot.session_id!;
    const folder = f.store.must<Workspace>('workspaces', row(f, old).workspace_id!).path;
    change(folder);
    nearContextLimit(f, old);

    afterSpawnedTurn(ctxOf(f), old);
    await eventually(
      () => payloads(f, 'bot.rotation_held').length + payloads(f, 'bot.rotated').length > 0,
      () => f.control.tick(),
    );
    await rotationsAfter(f, () => afterSpawnedTurn(ctxOf(f), old));

    expect(bots(f)).toEqual([bot]);
    expect(row(f, old).stop_requested).toBeUndefined();
    expect(existsSync(path.join(folder, 'draft.txt'))).toBe(true);
    expect(payloads(f, 'bot.rotated')).toEqual([]);
    expect(payloads(f, 'bot.rotation_held')).toEqual([{ bot_id: bot.id }]);
    expect(f.store.list<ChannelMessage>('channel_messages')).toEqual([
      expect.objectContaining({
        author: { kind: 'system' },
        text: expect.stringContaining('land or hand off'),
      }),
    ]);
  },
);

it('moves a bot to a new session only after a turn queued behind its handoff ends', async () => {
  const f = await workbenchFixture();
  const bot = await createBot(f, { template: 'delivery', name: 'Shipper' });
  const old = bot.session_id!;
  nearContextLimit(f, old);

  let later!: SessionTurn;
  const state = () => f.store.must<SessionTurn>('session_turns', later.id).state;
  await rotationsAfter(f, async () => {
    afterSpawnedTurn(ctxOf(f), old);
    later = queueTurn(
      ctxOf(f),
      row(f, old),
      `fixture-script\n${JSON.stringify([{ hang: true }])}`,
      'notice',
      'channel message',
    );
    await eventually(
      () => state() !== 'queued',
      () => f.control.tick(),
    );
  });

  expect(state()).toBe('running');
  expect(bots(f)).toEqual([bot]);
  expect(payloads(f, 'bot.rotated')).toEqual([]);

  f.call('session.interrupt', { session_id: old }, row(f, old).revision);
  await eventually(
    () => bots(f)[0]!.session_id !== old,
    () => f.control.tick(),
  );
  expect(payloads(f, 'bot.rotated')).toEqual([
    expect.objectContaining({ from_session_id: old, session_id: bots(f)[0]!.session_id }),
  ]);
});

it.each(['worktree', 'in_place'] as const)(
  'moves the resident main agent working in %s to the new session of its bot, though the project folder has uncommitted files',
  async (workspace) => {
    const f = await workbenchFixture();
    const resident = await f.call<Promise<Session>>('session.create', {
      project_id: f.project.id,
      runtime: f.adapter.name,
      input: 'Keep the project moving',
      purpose: 'conductor',
      workspace,
    });
    await settle(f, resident);
    f.call('project.resident.set', { project_id: f.project.id, session_id: resident.id });
    writeFileSync(path.join(f.source, 'draft.txt'), 'x\n');
    nearContextLimit(f, resident.id);

    afterSpawnedTurn(ctxOf(f), resident.id);
    await eventually(
      () => bots(f)[0]!.session_id !== resident.id,
      () => f.control.tick(),
    );

    expect(f.store.must<Project>('projects', f.project.id).resident).toEqual({
      session_id: bots(f)[0]!.session_id,
      since: expect.any(Number),
    });
  },
);

function stalledDelivery(f: Fixture, gap: number) {
  let skew = 0;
  vi.spyOn(f.store, 'now').mockImplementation(() => Date.now() + skew);
  const { bot } = botSession(f, ['read', 'channel', 'delivery']);
  const project = f.store.must<Project>('projects', f.project.id);
  f.store.update<Project>(
    'projects',
    {
      ...project,
      bots: project.bots!.map((each) =>
        each.id === bot.id
          ? { ...each, wake: { max_turns_per_day: 12, min_interval_seconds: 5 } }
          : each,
      ),
    },
    project.revision,
  );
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
    owner_bot_id: bot.id,
  });
  const wake = () => {
    skew += gap;
    f.store.insert('seen_cursors', {
      id: `channel-inbox:${delivery.id}`,
      revision: 1,
      delivery_id: delivery.id,
      progress: { stage: 'review', head_sha: null, revision: 1 },
      lines: ['review_failed'],
    });
    wakeInboxBots(ctxOf(f));
  };
  return { bot, delivery, wake };
}

it('lists a bot stopped on a delivery without progress as paused until the user writes in the thread', async () => {
  const f = await workbenchFixture();
  const { bot, delivery, wake } = stalledDelivery(f, 31_000);

  for (let n = 0; n < 3; n++) wake();
  expect(f.control.projectBots(user, f.project.id).paused).toEqual([]);
  wake();
  expect(f.control.projectBots(user, f.project.id).paused).toEqual([
    { bot_id: bot.id, delivery_id: delivery.id },
  ]);

  f.call('channel.post', {
    project_id: f.project.id,
    delivery_id: delivery.id,
    text: 'Try a smaller export first',
  });
  expect(f.control.projectBots(user, f.project.id).paused).toEqual([]);
});

it('does not pause a bot for decisions that only join the batch it was woken for', async () => {
  const f = await workbenchFixture();
  const { bot, delivery, wake } = stalledDelivery(f, 0);

  for (let n = 0; n < 5; n++) wake();

  expect(f.control.projectBots(user, f.project.id).paused).toEqual([]);
  expect(
    f.control.projectChannel(user, { project_id: f.project.id, delivery_id: delivery.id }).messages,
  ).toMatchObject([
    { delivered_to: [bot.id], woken: [bot.id] },
    ...Array(4).fill({ delivered_to: [bot.id], woken: [] }),
  ]);
});
