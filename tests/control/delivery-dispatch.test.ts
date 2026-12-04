import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  id,
  type Delivery,
  type DeliveryDispatch,
  type Review,
  type Session,
  type SessionTurn,
} from '@pantheon/domain';
import { command } from '@pantheon/protocol';
import { eventually, user } from '../helpers.js';
import { botSession, git, workbenchFixture } from './workbench-fixture.js';

async function setup() {
  const f = await workbenchFixture({ delay: 100 });
  const base = git(f.source, 'rev-parse', 'HEAD');
  git(f.source, 'switch', '-qc', 'feature');
  const change = (message: string) => {
    writeFileSync(path.join(f.source, 'answer.txt'), message + '\n');
    git(f.source, 'add', 'answer.txt');
    git(f.source, 'commit', '-qm', message);
    return git(f.source, 'rev-parse', 'HEAD');
  };
  const head = change('new answer');
  const delivery: Delivery = {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    title: 'Answer',
    root: f.source,
    branch: 'feature',
    target_branch: 'main',
    writer: 'fixture-writer',
    reviewer: f.adapter.name,
    created_at: f.store.now(),
    contract: {
      version: 1,
      criteria: ['Review the answer'],
      revised_at: 1,
      accepted: { by: user.id, at: 2 },
    },
  };
  f.store.insert('deliveries', delivery);
  const input = { delivery_id: delivery.id, contract_version: 1, base_sha: base, head_sha: head };
  const queue = () => f.call<Promise<DeliveryDispatch>>('delivery.dispatch.queue', input);
  const jobs = () => f.control.projectDeliveryDispatches(user, f.project.id);
  const job = () => jobs()[0]!;
  const tick = () => f.control.tick();
  return { f, delivery, input, queue, job, tick };
}

it('rejects stale ranges, versions, session-originated user authorizations and bots other than the owner', async () => {
  const { f, input, delivery } = await setup();
  for (const changed of [{ head_sha: input.base_sha }, { contract_version: 0 }]) {
    await expect(
      f.call('delivery.dispatch.queue', { ...input, ...changed }),
    ).rejects.toHaveProperty('code', 'revision_conflict');
  }
  await expect(
    f.control.execute(
      user,
      command(user.id, 'delivery.dispatch.queue', input, null, id(), 'session-id'),
    ),
  ).rejects.toHaveProperty('code', 'permission_denied');
  const owner = botSession(f, ['read', 'channel', 'delivery']);
  const stranger = botSession(f, ['read', 'channel', 'delivery'], 'Stranger');
  f.store.update<Delivery>(
    'deliveries',
    { ...delivery, owner_bot_id: owner.bot.id },
    delivery.revision,
  );
  await expect(
    f.call('delivery.dispatch.queue', input, null, stranger.principal),
  ).rejects.toHaveProperty('code', 'permission_denied');
  expect(f.store.list('delivery_dispatches')).toEqual([]);
  await expect(
    f.call('delivery.dispatch.queue', input, null, owner.principal),
  ).resolves.toMatchObject({ requested_by: owner.principal.id, state: 'queued' });
});

it('resumes a queued authorization after restart, waits for native runtime and slot, records ACK and completes one review', async () => {
  const { f, input, delivery, queue, job, tick } = await setup();
  const occupied: Session = {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    runtime: f.adapter.name,
    state: 'running',
    turn_count: 1,
  };
  const turn: SessionTurn = {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    session_id: occupied.id,
    input: 'busy',
    kind: 'send',
    delivery: 'delivered',
    state: 'running',
  };
  const auth = await queue();
  await f.restart();
  f.control['ctx'].runtimeStatus.set(f.adapter.name, {
    connection: { connected: false, held_session_count: 0, held_session_ids: [] },
  });
  await tick();
  expect(job()).toMatchObject({ id: auth.id, state: 'queued', reason: 'runtime_held' });
  f.control['ctx'].runtimeStatus.delete(f.adapter.name);
  f.store.insert('sessions', occupied);
  f.store.insert('session_turns', turn);
  await tick();
  expect(job()).toMatchObject({ state: 'queued', reason: 'reviewer_capacity' });
  expect(f.start).not.toHaveBeenCalled();
  f.store.update('session_turns', { ...turn, state: 'completed' }, turn.revision);
  await Promise.all([tick(), tick()]);
  expect(job()).toMatchObject({ state: 'dispatched', dispatched_at: expect.any(Number) });
  expect(job().acknowledged_at).toBeUndefined();
  expect(f.store.must<Review>('reviews', job().review_id!)).toMatchObject({
    delivery_dispatch_id: auth.id,
    delivery_contract_version: 1,
    range: { to_sha: input.head_sha, from_sha: input.base_sha },
    runtimes: [delivery.reviewer],
  });
  await f.restart();
  await eventually(() => job().state === 'acknowledged', tick);
  await eventually(() => job().state === 'completed', tick);
  expect(job()).toMatchObject({
    acknowledged_at: expect.any(Number),
    finished_at: expect.any(Number),
  });
  const persisted = job();
  await f.restart();
  await tick();
  expect(job()).toEqual(persisted);
  expect(f.start).toHaveBeenCalledTimes(1);
  expect(f.store.list('reviews')).toHaveLength(1);
});
