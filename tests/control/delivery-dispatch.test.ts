import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  id,
  type Delivery,
  type DeliveryDispatch,
  type Review,
  type Session,
  type SessionTurn,
  type WorkflowPolicy,
} from '@pantheon/domain';
import { command } from '@pantheon/protocol';
import { eventually, user } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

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
  const manual = () =>
    f.call('review.range', {
      delivery_id: delivery.id,
      root: f.source,
      base: 'refs/heads/main',
      head: 'refs/heads/feature',
      expected_contract_version: 1,
      expected_range: { from_sha: base, to_sha: head },
    });
  return { f, delivery, input, queue, job, tick, manual, change };
}

it('replays one authorization, excludes concurrent/manual duplicates and cancels only the queued revision', async () => {
  const { f, input, job, tick, manual } = await setup();
  const request = command(user.id, 'delivery.dispatch.queue', input);
  const other = command(user.id, 'delivery.dispatch.queue', input);
  const requests = [request, other];
  const concurrent = await Promise.allSettled(requests.map((req) => f.control.execute(user, req)));
  expect(concurrent.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  const [created] = f.store.list<DeliveryDispatch>('delivery_dispatches');
  expect(created).toBeTruthy();
  const accepted = requests[concurrent.findIndex((result) => result.status === 'fulfilled')]!;
  expect(await f.control.execute(user, accepted)).toMatchObject({ id: created!.id });
  await expect(Promise.resolve().then(manual)).rejects.toHaveProperty('code', 'resource_busy');
  const cancel = (rev: number) =>
    f.call('delivery.dispatch.cancel', { dispatch_id: created!.id }, rev);
  expect(() => cancel(99)).toThrow('revision');
  expect(cancel(created!.revision)).toMatchObject({ state: 'cancelled' });
  await tick();
  expect(job().review_id).toBeUndefined();
  expect(f.store.list('reviews')).toHaveLength(0);
  expect(f.start).not.toHaveBeenCalled();
});

it('rejects stale ranges, versions and session-originated user authorizations', async () => {
  const { f, input } = await setup();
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
  expect(f.store.list('delivery_dispatches')).toEqual([]);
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

it('waits for project budget and then dispatches the existing authorization once', async () => {
  const { f, queue, job, tick } = await setup();
  const policy = f.call<WorkflowPolicy>('workflow.policy.set', {
    project_id: f.project.id,
    project_budget: { input_tokens: 1 },
  });
  const spent = f.store.insert<SessionTurn>('session_turns', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    session_id: id(),
    kind: 'send',
    input: 'Earlier work',
    state: 'completed',
    delivery: 'delivered',
    usage: { input_tokens: 2, output_tokens: 0 },
  });
  const clock = vi.spyOn(f.store, 'now').mockReturnValue(policy.project_budget!.since + 1);
  f.store.event('turn.completed', spent, f.project.id, {});
  clock.mockRestore();
  const queued = await queue();
  await tick();
  expect(job()).toMatchObject({
    id: queued.id,
    state: 'queued',
    reason: 'project_budget_exhausted',
  });
  expect(f.store.list('reviews')).toHaveLength(0);
  f.call(
    'workflow.policy.set',
    {
      project_id: f.project.id,
      project_budget: { input_tokens: 100 },
    },
    policy.revision,
  );
  await tick();
  expect(job()).toMatchObject({ id: queued.id, state: 'dispatched' });
  expect(f.store.list('reviews')).toHaveLength(1);
});

it('rechecks both a changed contract and a moved Git head without sending the old authorization', async () => {
  const { f, delivery, queue, job, tick, change } = await setup();
  await queue();
  const changed = f.store.update(
    'deliveries',
    { ...delivery, contract: { ...delivery.contract!, version: 2 } },
    delivery.revision,
  );
  await tick();
  expect(job()).toMatchObject({ state: 'failed', reason: 'revision_conflict' });
  f.store.update('deliveries', delivery, changed.revision);
  await queue();
  change('another answer');
  await tick();
  expect(job()).toMatchObject({ state: 'failed', reason: 'revision_conflict' });
  expect(f.store.list('reviews')).toHaveLength(0);
  expect(f.start).not.toHaveBeenCalled();
});

it('leaves a lost native send receipt unknown across ticks and restart until the user approves a new job', async () => {
  const { f, queue, job, tick } = await setup();
  const send = vi
    .spyOn(f.adapter, 'send')
    .mockRejectedValueOnce(new Error('fixture lost reply after sending'));
  await queue();
  await eventually(() => job().state === 'unknown', tick);
  expect(job()).toMatchObject({ reason: 'native_delivery_unknown' });
  expect(job().acknowledged_at).toBeUndefined();
  await f.restart();
  await tick();
  expect(job().state).toBe('unknown');
  expect(send).toHaveBeenCalledTimes(1);
  expect(f.store.list('reviews')).toHaveLength(1);
  const next = await queue();
  expect(next.state).toBe('queued');
  expect(f.store.list('delivery_dispatches')).toHaveLength(2);
});

it('retains an uncertain native execution after a process crash without launching it a second time', async () => {
  const { f, queue, job, tick } = await setup();
  await queue();
  await tick();
  expect(job().state).toBe('dispatched');
  const [row] = f.store.pending().filter((out) => out.kind === 'session.turn');
  f.store.mark(row!.id, 'sent');
  await f.restart();
  await tick();
  expect(job()).toMatchObject({ state: 'unknown', reason: 'native_delivery_unknown' });
  expect(job().acknowledged_at).toBeUndefined();
  await f.restart();
  await tick();
  expect(f.start).not.toHaveBeenCalled();
  expect(f.store.list('reviews')).toHaveLength(1);
});

it('honors a cancellation racing review preparation before committing the reviewer turn', async () => {
  const { f, queue, job, tick } = await setup();
  const auth = await queue();
  const run = f.control.execute.bind(f.control);
  const hook = vi.spyOn(f.control, 'execute').mockImplementation((principal, raw) => {
    const result = run(principal, raw);
    if ((raw as { type: string }).type === 'review.range')
      run(
        user,
        command(user.id, 'delivery.dispatch.cancel', { dispatch_id: auth.id }, auth.revision),
      );
    return result;
  });
  await tick();
  hook.mockRestore();
  expect(job().state).toBe('cancelled');
  expect(f.store.list('reviews')).toEqual([]);
  expect(f.start).not.toHaveBeenCalled();
});

it('preserves the transaction receipt if the daemon loses its response after creating the review', async () => {
  const { f, queue, job, tick } = await setup();
  await queue();
  vi.spyOn(f.control, 'failpoint').mockImplementation((point) => {
    if (point === 'after_commit_before_send') throw new Error('lost command response');
  });
  await tick();
  expect(job().state).toBe('dispatched');
  await f.restart();
  await eventually(() => job().state === 'completed', tick);
  expect(f.store.list('reviews')).toHaveLength(1);
  expect(f.start).toHaveBeenCalledTimes(1);
});
