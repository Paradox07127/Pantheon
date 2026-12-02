import { advanceDeliveryInbox } from '../../packages/control/dist/delivery-inbox.js';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { FixtureAdapter } from '@pantheon/adapters';
import {
  id,
  type Delivery,
  type DeliveryDispatch,
  type DeliveryHandoff,
  type DeliveryWatch,
  type Review,
  type Session,
} from '@pantheon/domain';
import { command } from '@pantheon/protocol';
import { advanceDeliveryWatches } from '../../packages/control/src/delivery-watch.js';
import { advanceDeliveryDispatches } from '../../packages/control/src/delivery-dispatch.js';
import { eventually, user } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

async function setup(fromInbox = false) {
  const f = await workbenchFixture(),
    reviewer = new FixtureAdapter();
  reviewer.name = 'reviewer';
  f.control.adapters.set(reviewer.name, reviewer);
  git(f.source, 'switch', '-qc', 'feature');
  const head = git(f.source, 'rev-parse', 'HEAD');
  const writer = await f.call<Promise<Session>>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    workspace: 'in_place',
    input: 'fixture-script\n[{"say":"Ready"}]',
  });
  await eventually(
    () => f.store.must<Session>('sessions', writer.id).state === 'open',
    () => f.control.tick(),
  );
  const draft = await f.call<Promise<Delivery>>('delivery.create', {
    project_id: f.project.id,
    root: f.source,
    branch: 'feature',
    target_branch: 'main',
    writer: f.adapter.name,
    reviewer: reviewer.name,
    title: 'Export',
    criteria: ['Use the header'],
  });
  const d = f.call<Delivery>(
    'delivery.contract.accept',
    { delivery_id: draft.id, version: 1 },
    draft.revision,
  );
  const send = f.adapter.send.bind(f.adapter);
  vi.spyOn(f.adapter, 'send').mockImplementation((handle, turn) => {
    const ack = turn.input.match(/^ACCEPT [^\s]+$/m)?.[0];
    return send(
      handle,
      turn.confirmation_only
        ? { ...turn, input: 'fixture-script\n' + JSON.stringify([{ say: ack }]) }
        : turn,
    );
  });
  const query = () =>
    f.control.projectDeliveryInbox(user, { project_id: f.project.id, status: 'all' });
  if (fromInbox) {
    f.call('delivery.coordinator.set', { project_id: f.project.id, name: 'Release coordinator' });
    await advanceDeliveryInbox(f.control['ctx']);
  }
  const decision = fromInbox
    ? query().items.find((row) => row.kind === 'choose_writer')
    : undefined;
  if (fromInbox) expect(decision?.actions).toEqual(['offer_handoff']);
  const h = await f.call<Promise<DeliveryHandoff>>(
    'delivery.handoff.offer',
    {
      delivery_id: d.id,
      session_id: writer.id,
      ...(decision && { decision_id: decision.id, decision_revision: decision.revision }),
      expected_head: head,
      expected_target: head,
      contract_version: 1,
    },
    d.revision,
  );
  await eventually(
    () => f.store.must<DeliveryHandoff>('delivery_handoffs', h.id).state === 'accepted',
    () => f.control.tick(),
  );
  if (fromInbox) await advanceDeliveryInbox(f.control['ctx']);
  const watchDecision = fromInbox
    ? query().items.find((row) => row.kind === 'authorize_watch' && row.status === 'open')
    : undefined;
  if (fromInbox) expect(watchDecision?.actions).toEqual(['arm_watch']);
  const input = {
    ...(watchDecision && {
      decision_id: watchDecision.id,
      decision_revision: watchDecision.revision,
    }),
    delivery_id: d.id,
    handoff_id: h.id,
    contract_version: 1,
    expected_head: head,
    expected_target: head,
    expires_at: f.store.now() + 60000,
  };
  const arm = () => f.call<Promise<DeliveryWatch>>('delivery.watch.arm', input, d.revision);
  const cancel = (w: DeliveryWatch) =>
    f.call<DeliveryWatch>('delivery.watch.cancel', { watch_id: w.id }, w.revision);
  const scan = () => advanceDeliveryWatches(f.control['ctx']);
  const dispatch = () =>
    advanceDeliveryDispatches(f.control['ctx'], (p, c) => f.control.execute(p, c));
  const read = (w: DeliveryWatch) => f.control.deliveryWatchRead(user, w.id);
  const jobs = () => f.store.list<DeliveryDispatch>('delivery_dispatches');
  const add = (file: string) => {
    writeFileSync(path.join(f.source, file), file + '\n');
    git(f.source, 'add', '--', file);
    git(f.source, 'commit', '-qm', file);
    return git(f.source, 'rev-parse', 'HEAD');
  };
  return {
    f,
    d,
    h,
    input,
    arm,
    cancel,
    scan,
    dispatch,
    read,
    jobs,
    add,
    head,
    writer,
    query,
    decision,
    watchDecision,
  };
}

it('requires a direct user confirmation of the current accepted handoff and consumes an exact commit only once after restart', async () => {
  const { f, d, input, scan, dispatch, read, jobs, add, head } = await setup();
  await expect(
    f.call(
      'delivery.watch.arm',
      { ...input, expires_at: input.expires_at + 8 * 86400000 },
      d.revision,
    ),
  ).rejects.toHaveProperty('code', 'invalid_input');
  await expect(f.call('delivery.watch.arm', input, d.revision - 1)).rejects.toHaveProperty(
    'code',
    'revision_conflict',
  );
  await expect(
    f.call('delivery.watch.arm', { ...input, expected_target: 'other' }, d.revision),
  ).rejects.toHaveProperty('code', 'revision_conflict');
  const c = command(user.id, 'delivery.watch.arm', input, d.revision);
  await expect(
    f.control.execute(user, { ...c, from_session_id: 'session' }),
  ).rejects.toHaveProperty('code', 'permission_denied');
  expect(() =>
    f.call('delivery.watch.arm', input, d.revision, { id: 'personal', role: 'personal' }),
  ).toThrow('personal agent');
  const w = (await f.control.execute(user, c)) as DeliveryWatch;
  expect(await f.control.execute(user, { ...c, command_id: id() })).toEqual(w);
  expect((await f.control.deliveryRead(user, d.id)).can_arm_watch).toBe(false);
  expect(() => f.control.deliveryWatchRead({ id: 'x', role: 'personal' }, w.id)).toThrow();
  await f.restart();
  const changed = add('export.txt');
  await Promise.all([scan(), scan()]);
  expect(read(w)).toMatchObject({
    state: 'consumed',
    observed_target_sha: head,
    observed_base_sha: head,
    observed_head_sha: changed,
    dispatch_state: 'queued',
  });
  expect(jobs()).toHaveLength(1);
  expect(jobs()[0]).toMatchObject({
    id: read(w).dispatch_id,
    watch_id: w.id,
    head_sha: changed,
    base_sha: head,
    observed_target_sha: head,
    requested_by: user.id,
  });
  await f.restart();
  await scan();
  await dispatch();
  expect(read(w)).toMatchObject({ dispatch_state: 'dispatched', review_id: expect.any(String) });
  await dispatch();
  await scan();
  expect(f.store.list<Review>('reviews')).toHaveLength(1);
  expect(jobs()).toHaveLength(1);
  const brief = await f.control.projectDeliveryBrief(
    { id: 'personal', role: 'personal' },
    d.project_id,
  );
  expect(brief.deliveries[0]?.watch).toMatchObject({
    id: w.id,
    dispatch_id: read(w).dispatch_id,
    review_id: read(w).review_id,
    observed_head_sha: changed,
  });
});

it('rolls back the dispatch and observation together and consumes the authorization once after recovery', async () => {
  const { f, arm, scan, read, add, jobs } = await setup();
  const w = await arm();
  const head = add('crash.txt');
  const ctx = f.control['ctx'];
  const failure = new Error('injected storage failure');
  vi.spyOn(ctx, 'failpoint').mockImplementationOnce((name) => {
    expect(name).toBe('watch_consumed_before_commit');
    throw failure;
  });
  const diagnostics = vi.spyOn(ctx, 'diagnostic').mockImplementation(() => {});
  await scan();
  expect(diagnostics).toHaveBeenCalledWith(failure);
  expect(read(w)).toMatchObject({ state: 'armed', revision: w.revision });
  expect(jobs()).toHaveLength(0);
  await f.restart();
  vi.spyOn(f.store, 'now').mockReturnValue(f.store.now() + 2000);
  await scan();
  expect(read(w)).toMatchObject({
    state: 'consumed',
    observed_head_sha: head,
    dispatch_state: 'queued',
  });
  expect(jobs()).toHaveLength(1);
});

it('expires a captured dispatch that is still queued without starting a review', async () => {
  const { f, arm, scan, read, dispatch, add, jobs } = await setup();
  const w = await arm();
  const head = add('delayed.txt');
  await scan();
  expect(read(w)).toMatchObject({
    state: 'consumed',
    observed_head_sha: head,
    dispatch_state: 'queued',
  });
  vi.spyOn(f.store, 'now').mockReturnValue(w.expires_at);
  await dispatch();
  expect(read(w)).toMatchObject({
    state: 'consumed',
    observed_head_sha: head,
    dispatch_state: 'failed',
  });
  expect(jobs()[0]?.reason).toBe('watch_expired');
  expect(f.store.list('reviews')).toHaveLength(0);
});

it.each(['armed', 'consumed'] as const)(
  'withdraws a %s authorization with revision protection and retains its consumption receipt',
  async (state) => {
    const { f, input, arm, cancel, read, scan, dispatch, add, jobs } = await setup();
    const w = await arm();
    add('changes.txt');
    if (state === 'consumed') await scan();
    const before = read(w);
    expect(() =>
      f.call('delivery.watch.cancel', { watch_id: w.id }, before.revision - 1),
    ).toThrow();
    cancel(before);
    await scan();
    await dispatch();
    expect(read(w)).toMatchObject({ state: 'cancelled', reason: 'watch_cancelled' });
    if (state === 'consumed')
      expect(read(w)).toMatchObject({
        dispatch_id: before.dispatch_id,
        dispatch_state: 'cancelled',
        observed_head_sha: before.observed_head_sha,
      });
    expect(f.store.list('reviews')).toHaveLength(0);
    expect(jobs()).toHaveLength(state === 'consumed' ? 1 : 0);
    expect(input.delivery_id).toBe(w.delivery_id);
  },
);

it.each([
  'target',
  'rewrite',
  'contract',
  'recall',
  'expired',
  'prior review',
  'workspace',
] as const)('reports %s drift without creating a review', async (reason) => {
  const { f, d, h, arm, read, scan, add, jobs } = await setup();
  const w = await arm();
  const reasons = {
    target: 'watch_target_changed',
    rewrite: 'watch_source_rewritten',
    contract: 'watch_contract_changed',
    recall: 'watch_handoff_changed',
    expired: 'watch_expired',
    'prior review': 'watch_already_reviewed',
    workspace: 'watch_workspace_changed',
  };
  if (reason === 'target') {
    git(f.source, 'switch', '-q', 'main');
    add('target.txt');
    git(f.source, 'switch', '-q', 'feature');
  } else if (reason === 'rewrite') {
    const other = git(f.source, 'commit-tree', 'HEAD^{tree}', '-m', 'unrelated history');
    git(f.source, 'update-ref', 'refs/heads/feature', other);
  } else if (reason === 'contract')
    f.call('delivery.contract.update', { delivery_id: d.id, criteria: ['new scope'] }, d.revision);
  else if (reason === 'recall')
    f.call(
      'delivery.handoff.recall',
      { handoff_id: h.id },
      f.store.must<DeliveryHandoff>('delivery_handoffs', h.id).revision,
    );
  else if (reason === 'expired') vi.spyOn(f.store, 'now').mockReturnValue(w.expires_at);
  else if (reason === 'prior review')
    f.store.insert('reviews', {
      id: id(),
      revision: 1,
      project_id: d.project_id,
      delivery_id: d.id,
      state: 'completed',
    });
  else git(f.source, 'switch', '-q', 'main');
  await scan();
  expect(read(w)).toMatchObject({
    state: reason === 'expired' ? 'expired' : 'failed',
    reason: reasons[reason],
  });
  expect(jobs()).toHaveLength(0);
});

it('does not capture uncommitted files or empty commits, then rejects target advance after capture even with the same merge base', async () => {
  const { f, arm, scan, read, dispatch, add, jobs, head } = await setup();
  const w = await arm();
  let now = f.store.now();
  vi.spyOn(f.store, 'now').mockImplementation(() => now);
  writeFileSync(path.join(f.source, 'untracked.txt'), 'not shipped');
  await scan();
  expect(read(w).state).toBe('armed');
  git(f.source, 'commit', '--allow-empty', '-qm', 'no file changes');
  now += 1500;
  await scan();
  expect(read(w).state).toBe('armed');
  const captured = add('real.txt');
  now += 1500;
  await scan();
  expect(read(w).state).toBe('consumed');
  git(f.source, 'switch', '-q', 'main');
  add('downstream.txt');
  git(f.source, 'switch', '-q', 'feature');
  expect(git(f.source, 'merge-base', 'main', 'feature')).toBe(head);
  await dispatch();
  expect(read(w)).toMatchObject({ dispatch_state: 'failed', observed_head_sha: captured });
  expect(jobs()[0]?.reason).toBe('watch_target_changed');
  expect(f.store.list('reviews')).toHaveLength(0);
});

it('resolves two user decisions through their own authorized handoff and watch receipts', async () => {
  const { f, d, h, input, arm, query, decision, watchDecision } = await setup(true);
  expect(query().items.find((i) => i.id === decision!.id)).toMatchObject({
    status: 'done',
    resolved_by: { kind: 'handoff', id: h.id },
  });
  expect(() =>
    f.call('delivery.inbox.read', { project_id: f.project.id, decision_id: watchDecision!.id }, 0),
  ).toThrow();
  f.call(
    'delivery.inbox.read',
    { project_id: f.project.id, decision_id: watchDecision!.id },
    watchDecision!.revision,
  );
  expect(query().items.find((i) => i.id === watchDecision!.id)).toMatchObject({
    status: 'open',
    revision: watchDecision!.revision,
    read_at: expect.any(Number),
  });
  await expect(
    f.call(
      'delivery.watch.arm',
      { ...input, decision_revision: watchDecision!.revision + 1 },
      d.revision,
    ),
  ).rejects.toHaveProperty('code', 'revision_conflict');
  expect(f.store.list('delivery_watches')).toHaveLength(0);
  f.store.db.exec(
    "CREATE TEMP TRIGGER reject_watch BEFORE INSERT ON delivery_watches BEGIN SELECT RAISE(ABORT,'injected storage failure'); END",
  );
  await expect(arm()).rejects.toThrow('injected storage failure');
  expect(query().items.find((i) => i.id === watchDecision!.id)).toMatchObject({
    status: 'open',
    revision: watchDecision!.revision,
  });
  f.store.db.exec('DROP TRIGGER reject_watch');
  const w = await arm();
  await f.restart();
  expect(query().items.find((i) => i.id === watchDecision!.id)).toMatchObject({
    status: 'done',
    resolved_by: { kind: 'watch', id: w.id },
    read_at: expect.any(Number),
  });
});
