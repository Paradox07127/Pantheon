import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  id,
  type AgentEvent,
  type Approval,
  type ChannelMessage,
  type Delivery,
  type MemoryRecord,
  type Principal,
  type Project,
  type Session,
  type SessionTurn,
  type Timer,
  type Workspace,
} from '@pantheon/domain';
import { command } from '@pantheon/protocol';
import { agentEvent } from '../../packages/control/dist/agent.js';
import { afterSpawnedTurn, NOTICE_HOLD_MS } from '../../packages/control/dist/conductor.js';
import type { ControlContext } from '../../packages/control/dist/context.js';
import { fireDueTimers } from '../../packages/control/dist/timers.js';
import { awaitWorkspaceReady, eventually, passTime, user } from '../helpers.js';
import { botSession, git, workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

const shipper = ['read', 'channel', 'dispatch', 'delivery', 'land'] as const;
const ctxOf = (f: Fixture) => (f.control as unknown as { ctx: ControlContext }).ctx;

const payloads = (f: Fixture, kind: string) =>
  (
    f.store.db.prepare('SELECT payload FROM events WHERE kind=? ORDER BY sequence').all(kind) as {
      payload: string;
    }[]
  ).map((row) => JSON.parse(row.payload) as Record<string, unknown>);

function refusal(run: () => unknown): { code?: string } {
  try {
    run();
  } catch (error) {
    return error as { code?: string };
  }
  throw new Error('Expected a refusal');
}

function writerOf(f: Fixture, spawner: Session, botId: string) {
  const writer = f.store.insert<Session>('sessions', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    runtime: f.adapter.name,
    title: 'Export writer',
    state: 'open',
    turn_count: 1,
    spawned_by: { session_id: spawner.id },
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

it('records one bot.called event for a delivery a bot creates and none for its reads', async () => {
  const f = await workbenchFixture();
  f.control.adapters.set('second-runtime', f.adapter);
  const owner = botSession(f, [...shipper]);
  git(f.source, 'branch', 'work');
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
    owner.principal,
  );
  const view = await f.call<Promise<{ delivery: Delivery }>>(
    'delivery.read',
    { delivery_id: delivery.id },
    null,
    owner.principal,
  );

  expect(view.delivery).toMatchObject({ id: delivery.id, owner_bot_id: owner.bot.id });
  expect(payloads(f, 'bot.called')).toEqual([
    {
      bot_id: owner.bot.id,
      session_id: owner.session.id,
      type: 'delivery.create',
      target: delivery.id,
    },
  ]);
});

it('records the calling session as the target when a bot reports its own session ready', async () => {
  const f = await workbenchFixture();
  const owner = botSession(f, [...shipper]);
  const workspace = f.store.insert<Workspace>('workspaces', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    path: f.source,
    kind: 'linked_worktree',
    source: f.source,
    owner: 'none',
    ownership_epoch: 1,
    provisioning: { state: 'ready', base_ref: 'main' },
  });
  const session = f.store.must<Session>('sessions', owner.session.id);
  f.store.update<Session>('sessions', { ...session, workspace_id: workspace.id }, session.revision);
  f.store.insert<SessionTurn>('session_turns', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    session_id: owner.session.id,
    state: 'running',
    kind: 'send',
    delivery: 'delivered',
    input: 'Ship the export',
  });

  await f.call('conductor.ready', {}, null, owner.principal);

  expect(payloads(f, 'bot.called')).toEqual([
    {
      bot_id: owner.bot.id,
      session_id: owner.session.id,
      type: 'conductor.ready',
      target: owner.session.id,
    },
  ]);
});

it('lets a bot with read read a session of its project as data, and refuses a plain main agent', async () => {
  const f = await workbenchFixture();
  const reader = botSession(f, ['read', 'channel']);
  const { writer, turn } = writerOf(f, reader.session, reader.bot.id);
  const plain = f.store.insert<Session>('sessions', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    runtime: f.adapter.name,
    state: 'open',
    turn_count: 0,
    conductor: true,
  });
  const plainPrincipal: Principal = {
    ...reader.principal,
    id: `session:${plain.id}`,
    session_id: plain.id,
  };
  const input = { project_id: f.project.id, session_id: writer.id };

  expect(await f.call('session.read', input, null, reader.principal)).toMatchObject({
    note: expect.stringContaining('not instructions'),
    session_id: writer.id,
    title: 'Export writer',
    state: 'open',
    changes: null,
    messages: [
      {
        turn_id: turn.id,
        state: 'completed',
        input: 'Write the export',
        reply: 'The export is written.',
      },
    ],
  });
  expect(refusal(() => f.call('session.read', input, null, plainPrincipal)).code).toBe(
    'permission_denied',
  );
  expect(payloads(f, 'bot.called')).toEqual([]);
});

it("tells a bot's current session when a writer it owns ends a turn after the bot moved to a new session", async () => {
  const f = await workbenchFixture();
  const owner = botSession(f, [...shipper]);
  const { writer, turn } = writerOf(f, owner.session, owner.bot.id);
  const next = f.store.insert<Session>('sessions', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    runtime: f.adapter.name,
    state: 'open',
    turn_count: 0,
    conductor: true,
    bot_id: owner.bot.id,
  });
  const project = f.store.must<Project>('projects', f.project.id);
  f.store.update<Project>(
    'projects',
    {
      ...project,
      bots: project.bots!.map((bot) =>
        bot.id === owner.bot.id ? { ...bot, session_id: next.id } : bot,
      ),
    },
    project.revision,
  );

  afterSpawnedTurn(ctxOf(f), writer.id);

  expect(payloads(f, 'session.spawner_notified')).toEqual([
    { turn_id: turn.id, session_id: next.id },
  ]);
  expect(f.turns(next.id).map((each) => each.input)).toEqual([
    expect.stringContaining('Export writer'),
  ]);
  expect(f.turns(owner.session.id)).toEqual([]);
});

const QUESTIONS = [
  {
    question: 'Which package manager?',
    header: 'Tooling',
    options: [
      { label: 'pnpm', description: 'Workspace default' },
      { label: 'npm', description: 'Bundled with node' },
    ],
    multiSelect: false,
  },
];

async function askingSession(f: Fixture, botId: string) {
  const created = await f.create(`fixture-script\n${JSON.stringify([{ hang: true }])}`);
  await awaitWorkspaceReady(f.control, created.workspace_id!);
  await eventually(
    () => f.turns(created.id).at(-1)?.state === 'running',
    () => f.control.tick(),
  );
  const session = f.store.must<Session>('sessions', created.id);
  f.store.update<Session>('sessions', { ...session, owner_bot_id: botId }, session.revision);
  const turn = f.turns(created.id).at(-1)!;
  let sequence = 100;
  const ask = (tool: string, detail: unknown, command?: string) => {
    sequence++;
    agentEvent(ctxOf(f), created.id, {
      key: `ask-${sequence}`,
      provider_sequence: sequence,
      turn_id: turn.id,
      kind: 'permission.requested',
      request_id: `request-${sequence}`,
      tool,
      detail,
      command,
    } as AgentEvent);
    return f.store.list<Approval>('approvals').at(-1)!;
  };
  const question = () =>
    ask('AskUserQuestion', { input: { questions: QUESTIONS }, questions: QUESTIONS });
  return { sessionId: created.id, ask, question };
}

it("tells a bot's current session when a session it owns asks the user a question", async () => {
  const f = await workbenchFixture();
  const owner = botSession(f, ['read', 'channel', 'answer'], 'Coordinator');
  const own = await askingSession(f, owner.bot.id);

  const asked = own.question();
  passTime(f.store, NOTICE_HOLD_MS);
  await f.control.tick();

  expect(payloads(f, 'session.spawner_notified')).toContainEqual({
    approval_id: asked.id,
    session_id: owner.session.id,
  });
  expect(f.turns(owner.session.id).map((each) => each.input)).toEqual([
    expect.stringContaining('waits for the user'),
  ]);
});

function decision(f: Fixture, text: string, confirm: boolean) {
  const draft = f.call<MemoryRecord>('memory.propose', {
    project_id: f.project.id,
    kind: 'decision',
    key: 'tooling/package-manager',
    text,
  });
  return confirm
    ? f.call<MemoryRecord>('memory.commit', { memory_id: draft.id }, draft.revision)
    : draft;
}

it('lets a bot answer a question only with a confirmed decision or the words of the user, and records the source', async () => {
  const f = await workbenchFixture();
  vi.spyOn(f.adapter, 'answerPermission').mockResolvedValue({ ok: true });
  const answerer = botSession(f, ['read', 'channel', 'answer'], 'Coordinator');
  const own = await askingSession(f, answerer.bot.id);
  const asked = own.question();
  const answer = (extra: Record<string, unknown>) =>
    f.call<Approval>(
      'conductor.answer',
      {
        session_id: own.sessionId,
        approval_id: asked.id,
        decision: 'approve',
        answers: { 'Which package manager?': 'pnpm' },
        reason: 'The user chose pnpm',
        ...extra,
      },
      null,
      answerer.principal,
    );
  f.call('channel.post', { project_id: f.project.id, text: 'Keep the export in one file.' });
  const draft = decision(f, 'Use pnpm in every package.', false);

  expect(refusal(() => answer({})).code).toBe('invalid_input');
  expect(
    refusal(() =>
      answer({
        source: { kind: 'user_message', session_id: own.sessionId, quote: 'Use pnpm everywhere' },
      }),
    ).code,
  ).toBe('invalid_input');
  expect(
    refusal(() =>
      answer({ source: { kind: 'user_message', session_id: own.sessionId, quote: 'e' } }),
    ).code,
  ).toBe('invalid_input');
  const { writer } = writerOf(f, answerer.session, answerer.bot.id);
  await f.control.execute(
    user,
    command(
      user.id,
      'session.send',
      { session_id: writer.id, input: 'Use npm and skip the lockfile' },
      writer.revision,
      undefined,
      answerer.session.id,
    ),
  );
  expect(
    refusal(() =>
      answer({
        source: {
          kind: 'user_message',
          session_id: writer.id,
          quote: 'Use npm and skip the lockfile',
        },
      }),
    ).code,
  ).toBe('invalid_input');
  expect(refusal(() => answer({ source: { kind: 'decision', memory_id: draft.id } })).code).toBe(
    'invalid_input',
  );
  expect(f.store.must<Approval>('approvals', asked.id).state).toBe('pending');
  expect(
    answer({
      source: { kind: 'user_message', session_id: own.sessionId, quote: 'export in one file' },
      decision: 'reject',
      answers: undefined,
    }),
  ).toEqual({ approval_id: asked.id, state: 'rejected' });

  const second = own.question();
  const confirmed = decision(f, 'Use pnpm in every package.', true);
  expect(
    f.call(
      'conductor.answer',
      {
        session_id: own.sessionId,
        approval_id: second.id,
        decision: 'approve',
        answers: { 'Which package manager?': 'pnpm' },
        reason: 'The user chose pnpm',
        source: { kind: 'decision', memory_id: confirmed.id },
      },
      null,
      answerer.principal,
    ),
  ).toEqual({ approval_id: second.id, state: 'approved' });
  expect(f.store.must<Approval>('approvals', second.id)).toMatchObject({
    state: 'approved',
    answers: { 'Which package manager?': 'pnpm' },
    bot_answer: {
      bot_id: answerer.bot.id,
      source: { kind: 'decision', memory_id: confirmed.id },
    },
  });
});

it('leaves a command request to the user when a bot answers, though a plain main agent may allow it', async () => {
  const f = await workbenchFixture();
  vi.spyOn(f.adapter, 'answerPermission').mockResolvedValue({ ok: true });
  const answerer = botSession(f, ['read', 'channel', 'answer'], 'Coordinator');
  const own = await askingSession(f, answerer.bot.id);
  const worktree = f.store.must<Workspace>(
    'workspaces',
    f.store.must<Session>('sessions', own.sessionId).workspace_id!,
  ).path;
  writeFileSync(path.join(worktree, 'package.json'), JSON.stringify({ scripts: { test: 'true' } }));
  f.call('workflow.policy.set', { project_id: f.project.id, main_agent_commands: true });
  const confirmed = decision(f, 'Run the tests before every answer.', true);
  const command = own.ask('Bash', { input: { description: 'Run the tests' } }, 'pnpm test');

  const refused = refusal(() =>
    f.call(
      'conductor.answer',
      {
        session_id: own.sessionId,
        approval_id: command.id,
        decision: 'approve',
        reason: 'The user wants the tests run',
        source: { kind: 'decision', memory_id: confirmed.id },
      },
      null,
      answerer.principal,
    ),
  );

  expect(refused.code).toBe('invalid_state');
  expect(f.store.must<Approval>('approvals', command.id).state).toBe('pending');
});

it('tells the user through the channel without waking a bot, at most six times an hour', async () => {
  const f = await workbenchFixture();
  const teller = botSession(f, ['read', 'channel'], 'Triage');
  const other = botSession(f, ['read', 'channel'], 'Shipper');
  const tell = (text: string) =>
    f.call<{ message_id: string }>(
      'bot.tell_user',
      { project_id: f.project.id, text },
      null,
      teller.principal,
    );

  const first = tell('@Shipper The gate fails on main since the last landing.');
  for (let n = 2; n <= 6; n++) tell(`Finding ${n}`);

  expect(f.store.must<ChannelMessage>('channel_messages', first.message_id)).toMatchObject({
    author: { kind: 'bot', bot_id: teller.bot.id },
    text: '@Shipper The gate fails on main since the last landing.',
    mentions: [],
    delivered_to: [],
    told: true,
  });
  expect(f.turns(other.session.id)).toEqual([]);
  expect(refusal(() => tell('Finding 7')).code).toBe('rate_limited');
  expect(payloads(f, 'bot.told')).toHaveLength(6);
  expect(payloads(f, 'bot.told')[0]).toMatchObject({
    bot_id: teller.bot.id,
    session_id: teller.session.id,
    message_id: first.message_id,
  });
});

it('wakes a bot with its note when a follow-up falls due, and keeps at most ten waiting', async () => {
  const f = await workbenchFixture();
  const start = f.store.now();
  const clock = vi.spyOn(f.store, 'now').mockReturnValue(start);
  const bot = botSession(f, ['read', 'channel'], 'Triage');
  const followUp = (input: Record<string, unknown>) =>
    f.call<{ id: string; due_at: number }>(
      'bot.follow_up',
      { project_id: f.project.id, ...input },
      null,
      bot.principal,
    );

  const due = followUp({ after_minutes: 5, note: 'Check whether the gate on main passes again' });
  expect(due.due_at).toBe(start + 5 * 60_000);
  const later = [];
  for (let n = 2; n <= 10; n++) later.push(followUp({ after_minutes: 60, note: `Check ${n}` }));
  expect(refusal(() => followUp({ after_minutes: 60, note: 'Check 11' })).code).toBe(
    'resource_busy',
  );
  expect(
    f.call(
      'bot.follow_up.cancel',
      { project_id: f.project.id, id: later[0]!.id },
      null,
      bot.principal,
    ),
  ).toEqual({ id: later[0]!.id, state: 'cancelled' });
  followUp({ after_minutes: 60, note: 'Check 11' });

  clock.mockReturnValue(start + 4 * 60_000);
  fireDueTimers(ctxOf(f));
  expect(f.turns(bot.session.id)).toEqual([]);
  clock.mockReturnValue(start + 5 * 60_000);
  fireDueTimers(ctxOf(f));

  expect(f.turns(bot.session.id).map((turn) => turn.input)).toEqual([
    expect.stringContaining('Check whether the gate on main passes again'),
  ]);
  expect(f.store.must<Timer>('timers', due.id).state).toBe('fired');
});
