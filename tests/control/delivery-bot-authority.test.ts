import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  id,
  type BotCapability,
  type Delivery,
  type DeliveryDispatch,
  type DeliveryHandoff,
  type Landing,
  type Principal,
  type Project,
  type Review,
  type Session,
  type SessionTurn,
  type Workspace,
} from '@pantheon/domain';
import { directs, sessionBotRefusal } from '../../packages/control/dist/bots.js';
import type { ControlContext } from '../../packages/control/dist/context.js';
import { eventually, settle, user } from '../helpers.js';
import { botSession, git, workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;
type Gate = { name: string; argv: string[] };

const passes: Gate = {
  name: 'Passes',
  argv: [process.execPath, '-e', "process.stdout.write('ok')"],
};
const shipper: BotCapability[] = ['read', 'channel', 'dispatch', 'delivery', 'land'];
const coordinating: BotCapability[] = ['read', 'channel', 'assign', 'answer'];
const ctxOf = (f: Fixture) => (f.control as unknown as { ctx: ControlContext }).ctx;

function takeOver(f: Fixture, deliveryId: string) {
  const delivery = f.store.must<Delivery>('deliveries', deliveryId);
  f.store.update<Delivery>(
    'deliveries',
    { ...delivery, taken_over_at: f.store.now() },
    delivery.revision,
  );
}

function commit(f: Fixture, files: [string, string | null][]) {
  for (const [file, contents] of files) {
    if (contents === null) git(f.source, 'rm', '--quiet', '--', file);
    else {
      mkdirSync(path.dirname(path.join(f.source, file)), { recursive: true });
      writeFileSync(path.join(f.source, file), contents);
      git(f.source, 'add', '--', file);
    }
  }
  git(f.source, 'commit', '--quiet', '-m', 'Change the work');
  return git(f.source, 'rev-parse', 'HEAD');
}

async function setup(
  options: { gate?: Gate; capabilities?: BotCapability[]; onMain?: [string, string][] } = {},
) {
  const f = await workbenchFixture();
  git(f.source, 'config', 'user.name', 'Source User');
  git(f.source, 'config', 'user.email', 'source@example.invalid');
  f.control.adapters.set('second-runtime', f.adapter);
  if (options.onMain) commit(f, options.onMain);
  await f.call(
    'project.gate.set',
    { project_id: f.project.id, root: f.source, commands: [options.gate ?? passes] },
    f.store.must<Project>('projects', f.project.id).revision,
  );
  const owner = botSession(f, options.capabilities ?? shipper);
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
  const base = git(f.source, 'rev-parse', 'main');
  return { f, owner, delivery, base };
}

function work(f: Fixture, files: [string, string | null][]) {
  git(f.source, 'switch', '--quiet', 'work');
  const head = commit(f, files);
  git(f.source, 'switch', '--quiet', 'main');
  return head;
}

function passingReview(f: Fixture, d: Delivery, base: string, head: string) {
  return f.store.insert<Review>('reviews', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    delivery_id: d.id,
    range: { source: f.source, from_sha: base, to_sha: head },
    refs: { base: 'main', head: 'work' },
    round: 1,
    runtimes: [d.reviewer],
    verdicts: [{ runtime: d.reviewer, verdict: 'pass', summary: 'Checked', at: 1 }],
    started_at: 1,
    ended_at: 2,
    state: 'completed',
    findings: [],
    session_ids: [],
  });
}

async function reviewed(
  options: Parameters<typeof setup>[0] = {},
  files = [['export.txt', 'export\n']] as [string, string | null][],
) {
  const s = await setup(options);
  const head = work(s.f, files);
  passingReview(s.f, s.delivery, s.base, head);
  const land = (principal: Principal, input: Record<string, unknown> = {}) =>
    s.f.call<Promise<Landing>>(
      'project.land',
      {
        root: s.f.source,
        branch: 'work',
        delivery_id: s.delivery.id,
        expected_head: head,
        expected_target: s.base,
        ...input,
      },
      null,
      principal,
    );
  return { ...s, head, land };
}

async function refusal(run: () => unknown) {
  try {
    await run();
  } catch (error) {
    return error as { code?: string; message?: string };
  }
  throw new Error('Expected the command to fail');
}

async function ended(f: Fixture, landingId: string) {
  await eventually(
    () =>
      ['landed', 'no_changes', 'blocked'].includes(
        f.store.must<Landing>('landings', landingId).state,
      ),
    () => f.control.tick(),
    20000,
  );
  return f.store.must<Landing>('landings', landingId);
}

it('makes the bot that creates a delivery its owner and refuses review and landing to another bot', async () => {
  const { f, owner, delivery, base, head, land } = await reviewed();
  const other = botSession(f, shipper, 'Other');
  expect(delivery.owner_bot_id).toBe(owner.bot.id);
  const queue = (principal: Principal) =>
    f.call<Promise<DeliveryDispatch>>(
      'delivery.dispatch.queue',
      { delivery_id: delivery.id, contract_version: 0, base_sha: base, head_sha: head },
      null,
      principal,
    );

  expect(await refusal(() => queue(other.principal))).toMatchObject({ code: 'permission_denied' });
  expect(await refusal(() => land(other.principal))).toMatchObject({ code: 'permission_denied' });
  expect(f.store.list('delivery_dispatches')).toEqual([]);
  expect(f.store.list('landings')).toEqual([]);

  expect(await queue(owner.principal)).toMatchObject({
    delivery_id: delivery.id,
    requested_by: owner.principal.id,
    state: 'queued',
  });
});

it('lets the owner bot revise and sign the contract under its own credential', async () => {
  const { f, owner, delivery } = await setup();
  const revised = f.call<Delivery>(
    'delivery.contract.update',
    { delivery_id: delivery.id, criteria: ['The export has a header'] },
    delivery.revision,
    owner.principal,
  );
  const signed = f.call<Delivery>(
    'delivery.contract.accept',
    { delivery_id: delivery.id, version: 1 },
    revised.revision,
    owner.principal,
  );
  expect(signed.contract?.accepted).toMatchObject({ by: owner.principal.id });
  expect(signed.taken_over_at).toBeUndefined();
});

it('refuses a landing to an owner bot without the land capability or that allows a gate change', async () => {
  const { f, owner, land } = await reviewed({ capabilities: ['read', 'channel', 'delivery'] });
  expect(await refusal(() => land(owner.principal))).toMatchObject({ code: 'permission_denied' });
  const lander = await reviewed();
  expect(
    await refusal(() => lander.land(lander.owner.principal, { allow_gate_change: true })),
  ).toMatchObject({ code: 'permission_denied' });
  expect(
    await refusal(() => lander.land(lander.owner.principal, { delivery_id: undefined })),
  ).toMatchObject({ code: 'permission_denied' });
  expect([...f.store.list('landings'), ...lander.f.store.list('landings')]).toEqual([]);
});

it('keeps the owner bot off a delivery the user landed until the user hands it back', async () => {
  const { f, owner, delivery, land } = await reviewed();
  const mine = await land(user);
  const taken = f.store.must<Delivery>('deliveries', delivery.id);
  expect(taken.taken_over_at).toEqual(expect.any(Number));
  f.store.update<Landing>(
    'landings',
    { ...f.store.must<Landing>('landings', mine.id), state: 'blocked', reason: 'gate_failed' },
    f.store.must<Landing>('landings', mine.id).revision,
  );

  expect(await refusal(() => land(owner.principal))).toMatchObject({
    code: 'permission_denied',
    message: expect.stringContaining('taken over'),
  });
  expect(
    await refusal(() =>
      f.call('delivery.hand_back', { delivery_id: delivery.id }, taken.revision, owner.principal),
    ),
  ).toMatchObject({ code: 'permission_denied' });

  const back = f.call<Delivery>('delivery.hand_back', { delivery_id: delivery.id }, taken.revision);
  expect(back.taken_over_at).toBeUndefined();
  expect(await land(owner.principal)).toMatchObject({
    state: 'queued',
    delivery_id: delivery.id,
    bot_id: owner.bot.id,
  });
});

function assign(f: Fixture, deliveryId: string, botId: string, principal: Principal = user) {
  return f.call<Delivery>(
    'delivery.assign',
    { delivery_id: deliveryId, bot_id: botId },
    f.store.must<Delivery>('deliveries', deliveryId).revision,
    principal,
  );
}

it('lets the coordinator bot give a delivery to another bot and wakes the new owner in its thread', async () => {
  const { f, delivery } = await setup();
  const coordinator = botSession(f, coordinating, 'Coordinator');
  const builder = botSession(f, shipper, 'Builder');

  expect(assign(f, delivery.id, builder.bot.id, coordinator.principal).owner_bot_id).toBe(
    builder.bot.id,
  );
  expect(f.store.kindEvents(f.project.id, ['delivery.assigned'])).toMatchObject([
    {
      payload: { delivery_id: delivery.id, bot_id: builder.bot.id, by_bot_id: coordinator.bot.id },
    },
  ]);
  expect(
    f.control.projectChannel(user, { project_id: f.project.id, delivery_id: delivery.id }).messages,
  ).toMatchObject([
    {
      author: { kind: 'system' },
      thread: { delivery_id: delivery.id },
      delivered_to: [builder.bot.id],
      woken: [builder.bot.id],
    },
  ]);
});

it('lets the user give a delivery they took over to another bot and hands it back', async () => {
  const { f, delivery } = await setup();
  const builder = botSession(f, shipper, 'Builder');
  takeOver(f, delivery.id);

  const assigned = assign(f, delivery.id, builder.bot.id);
  expect(assigned).toMatchObject({ owner_bot_id: builder.bot.id });
  expect(assigned.taken_over_at).toBeUndefined();
  expect(f.store.kindEvents(f.project.id, ['delivery.assigned'])).toMatchObject([
    { payload: { delivery_id: delivery.id, bot_id: builder.bot.id } },
  ]);
});

it.each<[string, (f: Fixture, other: Project) => { caller: Principal; botId: string }, string]>([
  [
    'a bot without the assign capability',
    (f) => ({
      caller: botSession(f, shipper, 'Lacks').principal,
      botId: botSession(f, shipper, 'Builder').bot.id,
    }),
    'permission_denied',
  ],
  [
    'a bot of another project',
    (f, other) => ({
      caller: botSession({ ...f, project: other }, coordinating, 'Foreign').principal,
      botId: botSession(f, shipper, 'Builder').bot.id,
    }),
    'permission_denied',
  ],
  [
    'a coordinator naming a bot of another project',
    (f, other) => ({
      caller: botSession(f, coordinating, 'Coordinator').principal,
      botId: botSession({ ...f, project: other }, shipper, 'Foreign').bot.id,
    }),
    'not_found',
  ],
  [
    'a coordinator after the user took the delivery over',
    (f) => {
      const delivery = f.store.list<Delivery>('deliveries')[0]!;
      takeOver(f, delivery.id);
      return {
        caller: botSession(f, coordinating, 'Coordinator').principal,
        botId: botSession(f, shipper, 'Builder').bot.id,
      };
    },
    'permission_denied',
  ],
])('refuses to give a delivery away for %s', async (_name, actors, code) => {
  const { f, owner, delivery } = await setup();
  const other = await f.call<Promise<Project>>('project.open', {
    name: 'Other project',
    roots: [mkdtempSync(path.join(f.root, 'other-'))],
  });
  const { caller, botId } = actors(f, other);

  expect(await refusal(() => assign(f, delivery.id, botId, caller))).toMatchObject({ code });
  expect(f.store.must<Delivery>('deliveries', delivery.id).owner_bot_id).toBe(owner.bot.id);
  expect(f.store.kindEvents(f.project.id, ['delivery.assigned'])).toEqual([]);
});

it('blocks a bot landing that changes the package manifest of a pnpm gate and asks the user', async () => {
  const { f, owner, delivery, land } = await reviewed(
    { gate: { name: 'Tests', argv: ['pnpm', 'test'] } },
    [['package.json', '{"scripts":{"test":"true"}}\n']],
  );
  const done = await ended(f, (await land(owner.principal)).id);
  expect(done).toMatchObject({
    state: 'blocked',
    reason: 'gate_files_changed',
    conflicts: ['package.json'],
  });
  expect(await f.control.deliveryRead(user, delivery.id)).toMatchObject({
    stage: 'blocked',
    next_actor: 'user',
    reason: 'gate_files_changed',
  });
  expect(f.control.needsYou(user, f.project.id).items).toContainEqual(
    expect.objectContaining({ delivery_id: delivery.id, delivery_attention: 'landing_blocked' }),
  );
});

it('blocks a bot landing that deletes a test file', async () => {
  const { f, owner, land } = await reviewed({ onMain: [['tests/export.test.ts', 'test\n']] }, [
    ['tests/export.test.ts', null],
    ['export.txt', 'export\n'],
  ]);
  const done = await ended(f, (await land(owner.principal)).id);
  expect(done).toMatchObject({
    state: 'blocked',
    reason: 'gate_files_changed',
    conflicts: ['tests/export.test.ts'],
  });
});

it('refuses a bot range review that no queued dispatch authorized while the budget is spent', async () => {
  const { f, owner, delivery, base, head } = await reviewed();
  f.call('workflow.policy.set', { project_id: f.project.id, project_budget: { input_tokens: 10 } });
  const spent = f.store.insert<SessionTurn>('session_turns', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    session_id: owner.session.id,
    state: 'completed',
    kind: 'send',
    delivery: 'delivered',
    input: 'Spend the budget',
    usage: { input_tokens: 10, output_tokens: 0 },
  });
  f.store.event('turn.completed', spent, f.project.id, {});
  const range = {
    root: f.source,
    base: 'refs/heads/main',
    head: 'refs/heads/work',
    expected_range: { from_sha: base, to_sha: head },
    expected_contract_version: 0,
  };

  for (const input of [{ ...range, delivery_id: delivery.id }, range])
    expect(await refusal(() => f.call('review.range', input, null, owner.principal))).toMatchObject(
      { code: 'permission_denied' },
    );
  expect(f.store.list('reviews')).toHaveLength(1);
  expect(
    await f.call<Promise<DeliveryDispatch>>(
      'delivery.dispatch.queue',
      { delivery_id: delivery.id, contract_version: 0, base_sha: base, head_sha: head },
      null,
      owner.principal,
    ),
  ).toMatchObject({ state: 'queued', reason: 'project_budget_exhausted' });
});

it('refuses a bot a second open delivery on a branch and leaves the user free to make one', async () => {
  const { f, owner } = await setup();
  const create = (principal: Principal) =>
    f.call<Promise<Delivery>>(
      'delivery.create',
      {
        project_id: f.project.id,
        root: f.source,
        branch: 'work',
        target_branch: 'main',
        writer: f.adapter.name,
        reviewer: 'second-runtime',
        title: 'Ship the export again',
      },
      null,
      principal,
    );
  for (const principal of [owner.principal, botSession(f, shipper, 'Other').principal])
    expect(await refusal(() => create(principal))).toMatchObject({
      code: 'invalid_state',
      message: expect.stringContaining('work'),
    });
  expect(await create(user)).toMatchObject({ branch: 'work' });
  expect(f.store.list('deliveries')).toHaveLength(2);
});

function branchSession(f: Fixture, botId: string) {
  const workspace = f.store.insert<Workspace>('workspaces', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    path: f.source,
    kind: 'linked_worktree',
    source: f.source,
    owner: 'none',
    ownership_epoch: 1,
    provisioning: { state: 'ready', base_ref: 'main', branch: 'work' },
  });
  return f.store.insert<Session>('sessions', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    runtime: f.adapter.name,
    state: 'open',
    turn_count: 0,
    owner_bot_id: botId,
    workspace_id: workspace.id,
  });
}

it('stops the owner bot directing a session on the branch of a delivery the user took over', async () => {
  const { f, owner, delivery } = await setup();
  const owned = branchSession(f, owner.bot.id);
  expect(directs(ctxOf(f), owner.principal, owned)).toBe(true);

  takeOver(f, delivery.id);

  expect(directs(ctxOf(f), owner.principal, owned)).toBe(false);
  expect(
    await refusal(() =>
      f.call(
        'conductor.message',
        { session_id: owned.id, text: 'Add the tests' },
        null,
        owner.principal,
      ),
    ),
  ).toMatchObject({ code: 'permission_denied' });
});

it('takes over a delivery given to another bot when the user writes to the session its old owner spawned', async () => {
  const { f, owner, delivery } = await setup();
  const owned = branchSession(f, owner.bot.id);
  assign(f, delivery.id, botSession(f, shipper, 'Builder').bot.id);

  expect(sessionBotRefusal(ctxOf(f), owned, owner.bot.id, 'land')).toBe('bot_not_owner');

  await f.call('session.send', { session_id: owned.id, input: 'I take this one' }, owned.revision);

  expect(f.store.must<Delivery>('deliveries', delivery.id).taken_over_at).toEqual(
    expect.any(Number),
  );
});

it('leaves a delivery on a same-named branch of another repository alone when the user writes to a session', async () => {
  const { f, owner, delivery } = await setup();
  const owned = branchSession(f, owner.bot.id);
  const elsewhere = f.store.insert<Delivery>('deliveries', {
    ...delivery,
    id: id(),
    revision: 1,
    root: path.join(f.root, 'other-repository'),
    owner_bot_id: botSession(f, shipper, 'Builder').bot.id,
  });

  expect(directs(ctxOf(f), owner.principal, owned)).toBe(true);

  await f.call('session.send', { session_id: owned.id, input: 'I take this one' }, owned.revision);

  expect(f.store.must<Delivery>('deliveries', delivery.id).taken_over_at).toEqual(
    expect.any(Number),
  );
  expect(f.store.must<Delivery>('deliveries', elsewhere.id).taken_over_at).toBeUndefined();
});

it.each<[string, (f: Fixture, botId: string, deliveryId: string) => void, string]>([
  [
    'the user takes over the delivery',
    (f, _botId, deliveryId) => takeOver(f, deliveryId),
    'delivery_taken_over',
  ],
  [
    'the bot loses the delivery capability',
    (f, botId) =>
      f.call('bot.update', { project_id: f.project.id, bot_id: botId, capabilities: ['land'] }),
    'bot_lacks_delivery',
  ],
  [
    'the bot is removed',
    (f, botId) => f.call('bot.remove', { project_id: f.project.id, bot_id: botId }),
    'bot_removed',
  ],
])('cancels a queued bot review when %s', async (_name, change, reason) => {
  const { f, owner, delivery, base, head } = await reviewed();
  const job = await f.call<Promise<DeliveryDispatch>>(
    'delivery.dispatch.queue',
    { delivery_id: delivery.id, contract_version: 0, base_sha: base, head_sha: head },
    null,
    owner.principal,
  );
  change(f, owner.bot.id, delivery.id);
  await f.control.tick();
  expect(f.store.must<DeliveryDispatch>('delivery_dispatches', job.id)).toMatchObject({
    state: 'cancelled',
    reason,
  });
  expect(f.store.list('reviews')).toHaveLength(1);
});

it.each<[string, (f: Fixture, deliveryId: string) => void, string]>([
  [
    'the user takes over the delivery',
    (f, deliveryId) => takeOver(f, deliveryId),
    'delivery_taken_over',
  ],
  [
    'the user gives the delivery to another bot',
    (f, deliveryId) => assign(f, deliveryId, botSession(f, shipper, 'Builder').bot.id),
    'bot_not_owner',
  ],
])(
  'blocks a bot landing at the fast-forward when %s while its gate runs',
  async (_name, change, reason) => {
    const { f, owner, delivery, base, land } = await reviewed();
    const release = path.join(f.root, 'release');
    await f.call(
      'project.gate.set',
      {
        project_id: f.project.id,
        root: f.source,
        commands: [
          {
            name: 'Wait for release',
            argv: [
              process.execPath,
              '-e',
              `const fs = require('node:fs'); const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) clearInterval(timer); }, 10);`,
            ],
          },
        ],
      },
      f.store.must<Project>('projects', f.project.id).revision,
    );
    const queued = await land(owner.principal);
    await eventually(
      () => f.store.must<Landing>('landings', queued.id).gate_started_at !== undefined,
      () => f.control.tick(),
      20000,
    );

    change(f, delivery.id);
    writeFileSync(release, 'release\n');

    expect(await ended(f, queued.id)).toMatchObject({ state: 'blocked', reason });
    expect(git(f.source, 'rev-parse', 'main')).toBe(base);
  },
);

it('blocks a queued bot landing once the bot loses the land capability', async () => {
  const { f, owner, land } = await reviewed();
  const queued = await land(owner.principal);
  f.call('bot.update', {
    project_id: f.project.id,
    bot_id: owner.bot.id,
    capabilities: ['delivery'],
  });
  expect(await ended(f, queued.id)).toMatchObject({ state: 'blocked', reason: 'bot_lacks_land' });
  expect(git(f.source, 'rev-parse', 'main')).toBe(queued.delivery_target_sha);
});

it('fails a queued bot handoff once the user takes over the delivery', async () => {
  const { f, owner } = await setup();
  const writer = await f.create('Write the export');
  await settle(f, writer);
  const branch = 'export';
  git(f.store.must<Workspace>('workspaces', writer.workspace_id!).path, 'switch', '-qc', branch);
  const delivery = await f.call<Promise<Delivery>>(
    'delivery.create',
    {
      project_id: f.project.id,
      root: f.source,
      branch,
      target_branch: 'main',
      writer: f.adapter.name,
      reviewer: 'second-runtime',
      title: 'Write the export',
      criteria: ['The export exists'],
    },
    null,
    owner.principal,
  );
  const signed = f.call<Delivery>(
    'delivery.contract.accept',
    { delivery_id: delivery.id, version: 1 },
    delivery.revision,
    owner.principal,
  );
  const view = await f.control.deliveryRead(user, delivery.id);
  const offer = await f.call<Promise<DeliveryHandoff>>(
    'delivery.handoff.offer',
    {
      delivery_id: delivery.id,
      session_id: writer.id,
      contract_version: 1,
      expected_head: view.head_sha,
      expected_target: view.target_sha,
    },
    signed.revision,
    owner.principal,
  );
  takeOver(f, delivery.id);
  await f.control.tick();
  expect(f.store.must<DeliveryHandoff>('delivery_handoffs', offer.id)).toMatchObject({
    state: 'failed',
    reason: 'delivery_taken_over',
  });
});
