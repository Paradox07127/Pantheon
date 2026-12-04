import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  id,
  type BotCapability,
  type Delivery,
  type DeliveryDispatch,
  type Landing,
  type Principal,
  type Project,
  type Review,
  type SessionTurn,
} from '@pantheon/domain';
import { eventually, user } from '../helpers.js';
import { botSession, git, workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;
type Gate = { name: string; argv: string[] };

const passes: Gate = {
  name: 'Passes',
  argv: [process.execPath, '-e', "process.stdout.write('ok')"],
};
const shipper: BotCapability[] = ['read', 'channel', 'dispatch', 'delivery', 'land'];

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
