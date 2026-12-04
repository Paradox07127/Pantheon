import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { id, type Bot, type Principal, type Project, type Session } from '@pantheon/domain';
import { command } from '@pantheon/protocol';
import { requireBotCapability } from '../../packages/control/dist/bots.js';
import { botToolNames, type ControlContext } from '../../packages/control/dist/context.js';
import { settle, user } from '../helpers.js';
import { botSession, workbenchFixture } from './workbench-fixture.js';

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
  expect(row(f, triage.session_id!)).toMatchObject({ conductor: true, bot_id: triage.id });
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
