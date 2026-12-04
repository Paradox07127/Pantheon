import { expect, it } from 'vitest';
import {
  id,
  type Delivery,
  type Principal,
  type Project,
  type Session,
  type SessionTurn,
} from '@pantheon/domain';
import { afterSpawnedTurn } from '../../packages/control/dist/conductor.js';
import type { ControlContext } from '../../packages/control/dist/context.js';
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
