import { expect, it, vi } from 'vitest';
import {
  id,
  type AgentEvent,
  type Delivery,
  type DeliveryHandoff,
  type Session,
  type SessionTurn,
  type Workspace,
} from '@pantheon/domain';
import { command } from '@pantheon/protocol';
import {
  advanceDeliveryHandoffs,
  claimDeliveryHandoff,
  observeHandoffEvent,
  recordHandoffTransport,
  recoverDeliveryHandoffs,
} from '../../packages/control/src/delivery-handoff.js';
import { queueHandoffTurn } from '../../packages/control/src/session.js';
import { eventually, user } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

async function setup() {
  const f = await workbenchFixture();
  const head = git(f.source, 'rev-parse', 'HEAD');
  git(f.source, 'switch', '-qc', 'feature');
  const w = f.store.insert<Workspace>('workspaces', {
    id: id(),
    revision: 1,
    kind: 'in_place',
    owner: 'none',
    ownership_epoch: 0,
    project_id: f.project.id,
    path: f.source,
    source: f.source,
  });
  const s = f.store.insert<Session>('sessions', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    runtime: f.adapter.name,
    workspace_id: w.id,
    title: 'Chosen writer',
    state: 'open',
    turn_count: 0,
    permission_mode: 'ask',
  });
  f.control.adapters.set('other', f.adapter);
  const draft = await f.call<Promise<Delivery>>('delivery.create', {
    project_id: f.project.id,
    root: f.source,
    branch: 'feature',
    target_branch: 'main',
    writer: s.runtime,
    reviewer: 'other',
    title: 'CSV export',
    criteria: ['Include the header'],
  });
  const d = f.call<Delivery>(
    'delivery.contract.accept',
    { delivery_id: draft.id, version: 1 },
    draft.revision,
  );
  const input = {
    delivery_id: d.id,
    session_id: s.id,
    contract_version: 1,
    expected_head: head,
    expected_target: head,
  };
  const c = command(user.id, 'delivery.handoff.offer', input, d.revision);
  const offer = () => f.call<Promise<DeliveryHandoff>>('delivery.handoff.offer', input, d.revision);
  const current = async () => (await f.control.deliveryRead(user, d.id)).handoffs![0]!;
  const recall = async () => {
    const h = await current();
    return f.call<DeliveryHandoff>('delivery.handoff.recall', { handoff_id: h.id }, h.revision);
  };
  const assign = async () => {
    const ctx = f.control['ctx'];
    await advanceDeliveryHandoffs(ctx, (h, text) => queueHandoffTurn(ctx, h, text));
    const h = await current();
    expect(h.state).toBe('assigned');
    return f.store.must<SessionTurn>('session_turns', h.turn_id!);
  };
  return { f, d, w, s, head, c, input, offer, current, recall, assign };
}

it('admits only the chosen writer on its checked-out project branch and replays one authorized offer', async () => {
  const { f, d, s, c, input, current, offer, recall } = await setup();
  expect(await f.control.deliveryHandoffCandidates(user, d.id)).toEqual([
    {
      session_id: s.id,
      title: s.title,
      runtime: s.runtime,
      workspace_path: f.source,
      branch: 'feature',
      busy: false,
    },
  ]);
  await expect(
    f.control.deliveryHandoffCandidates({ id: 'observer', role: 'personal' }, d.id),
  ).rejects.toHaveProperty('code', 'permission_denied');
  for (const override of [
    { contract_version: 2 },
    { expected_head: 'moved' },
    { review_id: 'other' },
  ]) {
    await expect(
      f.call<Promise<DeliveryHandoff>>(
        'delivery.handoff.offer',
        { ...input, ...override },
        d.revision,
      ),
    ).rejects.toHaveProperty('code', 'revision_conflict');
  }
  await expect(f.control.execute(user, { ...c, from_session_id: s.id })).rejects.toHaveProperty(
    'code',
    'permission_denied',
  );
  const [one, two] = await Promise.allSettled([f.control.execute(user, c), offer()]);
  expect([one, two].map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
  const h = await current();
  if (one.status === 'fulfilled')
    expect(await f.control.execute(user, { ...c, command_id: id() })).toEqual(h);
  expect(h).not.toHaveProperty('nonce');
  expect(h).not.toHaveProperty('binding');
  expect(await f.control.deliveryRead(user, d.id)).toMatchObject({
    can_offer_handoff: false,
    next_session_id: s.id,
    next_actor: d.writer,
  });
  expect((await recall()).state).toBe('recalled');
  git(f.source, 'switch', '-q', 'main');
  expect(await f.control.deliveryHandoffCandidates(user, d.id)).toEqual([]);
  await expect(offer()).rejects.toHaveProperty('code', 'handoff_workspace_changed');
});

it('cancels only the assigned unsent turn and never claims a recalled authorization', async () => {
  const { f, offer, assign, recall, s, current } = await setup();
  await offer();
  const turn = await assign();
  const another = f.store.insert<SessionTurn>('session_turns', {
    ...turn,
    id: id(),
    handoff_id: undefined,
    origin: undefined,
  });
  await recall();
  expect(f.store.must<SessionTurn>('session_turns', turn.id)).toMatchObject({
    state: 'cancelled',
    delivery: 'failed',
  });
  expect(f.store.must<SessionTurn>('session_turns', another.id).state).toBe('queued');
  expect(f.store.must<Session>('sessions', s.id).state).toBe('running');
  await expect(claimDeliveryHandoff(f.control['ctx'], turn)).rejects.toHaveProperty(
    'code',
    'handoff_not_assigned',
  );
  expect(await current()).toMatchObject({ state: 'recalled' });
});

it('makes a stale pending binding terminal across further ticks', async () => {
  const { f, offer, current, w } = await setup();
  await offer();
  f.store.update<Workspace>('workspaces', { ...w, ownership_epoch: 1 }, w.revision);
  for (let i = 0; i < 2; i++)
    await advanceDeliveryHandoffs(f.control['ctx'], () => {
      throw Error('should not send');
    });
  expect(await current()).toMatchObject({ state: 'failed', reason: 'handoff_workspace_changed' });
  expect(f.store.list('session_turns')).toHaveLength(0);
});

it.each(['accepted', 'declined', 'unconfirmed', 'recalled'] as const)(
  'requires the exact native reply and retains a %s receipt',
  async (expected) => {
    const { f, s, d, offer, assign, current, recall } = await setup();
    await offer();
    const turn = await assign(),
      ctx = f.control['ctx'];
    await claimDeliveryHandoff(ctx, turn);
    await expect(claimDeliveryHandoff(ctx, turn)).rejects.toHaveProperty(
      'code',
      'handoff_not_assigned',
    );
    recordHandoffTransport(ctx, turn.id, 'queued');
    expect((await current()).delivered_at).toBeUndefined();
    const emit = (session: string, payload: object) =>
      observeHandoffEvent(ctx, session, {
        key: id(),
        provider_sequence: 1,
        turn_id: turn.id,
        ...payload,
      } as AgentEvent);
    const nonce = turn.input.match(/^ACCEPT (.+)$/m)![1];
    emit('other', { kind: 'writer_handoff.reply_text', text: 'bad' });
    emit(s.id, { kind: 'message.delta', text: 'bad' });
    emit(s.id, { kind: 'turn.started' });
    expect((await current()).state).toBe('delivered');
    const text = (expected === 'declined' ? 'DECLINE ' : 'ACCEPT ') + nonce;
    if (expected === 'recalled') await recall();
    emit(s.id, { kind: 'writer_handoff.reply_text', text });
    if (expected === 'unconfirmed') emit(s.id, { kind: 'writer_handoff.reply_text', text });
    emit(s.id, { kind: 'turn.completed', status: 'completed' });
    const h = await current();
    expect(h.state).toBe(expected);
    const owner = {
      next_actor: expected === 'accepted' ? d.writer : 'user',
      next_session_id: expected === 'accepted' ? s.id : null,
    };
    expect(await f.control.deliveryRead(user, d.id)).toMatchObject(owner);
    expect((await f.control.projectDeliveryBrief(user, d.project_id)).deliveries[0]).toMatchObject(
      owner,
    );
    expect(h.reply).toBe(
      expected === 'unconfirmed' ? undefined : expected === 'declined' ? 'declined' : 'accepted',
    );
    expect(h.delivered_at).toEqual(expect.any(Number));
    expect(
      JSON.stringify(
        await f.control.projectDeliveryBrief(
          { id: 'personal:test', role: 'personal' },
          d.project_id,
        ),
      ),
    ).not.toContain(nonce);
    await f.restart();
    expect(await current()).toEqual(h);
  },
);

it('marks an issued turn with no recoverable receipt unknown and never sends a replacement', async () => {
  const { f, offer, assign, current } = await setup();
  await offer();
  const turn = await assign();
  await claimDeliveryHandoff(f.control['ctx'], turn);
  const ctx = f.control['ctx'];
  ctx.store.transaction(() => recoverDeliveryHandoffs(ctx));
  expect(await current()).toMatchObject({ state: 'unknown', reason: 'native_delivery_unknown' });
  await advanceDeliveryHandoffs(ctx, () => {
    throw Error('must not redeliver');
  });
  expect(f.store.list('session_turns')).toHaveLength(1);
  await expect(offer()).rejects.toHaveProperty('code', 'resource_busy');
});

it('sends one confirmation-only turn to the original user-created session through the scheduler', async () => {
  const f = await workbenchFixture();
  git(f.source, 'switch', '-qc', 'feature');
  const head = git(f.source, 'rev-parse', 'HEAD');
  const writer = await f.call<Promise<Session>>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    workspace: 'in_place',
    input: 'Discuss the CSV export',
  });
  await eventually(
    () => f.store.must<Session>('sessions', writer.id).state === 'open',
    () => f.control.tick(),
  );
  f.control.adapters.set('other', f.adapter);
  const base = await f.call<Promise<Delivery>>('delivery.create', {
    project_id: f.project.id,
    root: f.source,
    branch: 'feature',
    target_branch: 'main',
    writer: f.adapter.name,
    reviewer: 'other',
    title: 'CSV export',
    criteria: ['The export has headers'],
  });
  const d = f.call<Delivery>(
    'delivery.contract.accept',
    { delivery_id: base.id, version: 1 },
    base.revision,
  );
  expect(
    (await f.control.deliveryHandoffCandidates(user, d.id)).map((c) => c.session_id),
  ).toContain(writer.id);
  const send = f.adapter.send.bind(f.adapter);
  const confirmation = vi.spyOn(f.adapter, 'send').mockImplementation((handle, turn) => {
    expect(handle.platform_session_id).toBe(writer.id);
    expect(turn.read_only).toBe(true);
    expect(turn.confirmation_only).toBe(true);
    const exact = turn.input.match(/^ACCEPT [^\s]+$/m)?.[0];
    expect(exact).toBeTruthy();
    return send(handle, { ...turn, input: 'fixture-script\n' + JSON.stringify([{ say: exact }]) });
  });
  const h = await f.call<Promise<DeliveryHandoff>>(
    'delivery.handoff.offer',
    {
      delivery_id: d.id,
      session_id: writer.id,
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
  expect(confirmation).toHaveBeenCalledTimes(1);
  const received = (await f.control.deliveryRead(user, d.id)).handoffs![0]!;
  expect(received).toMatchObject({
    id: h.id,
    session_id: writer.id,
    state: 'accepted',
    reply: 'accepted',
    delivered_at: expect.any(Number),
    reply_at: expect.any(Number),
  });
  expect(f.store.must<SessionTurn>('session_turns', received.turn_id!).handoff_id).toBe(h.id);
  expect(git(f.source, 'rev-parse', 'HEAD')).toBe(head);
});

it('keeps the reason a handoff turn was refused before it reached the writer', async () => {
  const { f, offer, assign, current } = await setup();
  await offer();
  const turn = await assign();
  recordHandoffTransport(f.control['ctx'], turn.id, 'rejected', 'handoff_preflight_failed');
  expect(await current()).toMatchObject({ state: 'failed', reason: 'handoff_preflight_failed' });
});

it.each(['oversize', 'pre-receipt failure'] as const)(
  'preserves uncertainty for %s native input before a confirmed native reply',
  async (mode) => {
    const { f, s, offer, assign, current } = await setup();
    await offer();
    const turn = await assign();
    const ctx = f.control['ctx'];
    await claimDeliveryHandoff(ctx, turn);
    const emit = (payload: object) =>
      observeHandoffEvent(ctx, s.id, {
        key: id(),
        provider_sequence: 1,
        turn_id: turn.id,
        ...payload,
      } as AgentEvent);
    const exact = turn.input.match(/^ACCEPT .+$/m)![0];
    emit({ kind: 'writer_handoff.reply_text', text: ' '.repeat(160) + exact });
    emit({ kind: 'turn.completed', status: mode === 'oversize' ? 'completed' : 'failed' });
    if (mode === 'oversize') {
      expect(await current()).toMatchObject({ state: 'unconfirmed', reason: 'no_explicit_reply' });
    } else {
      expect(await current()).toMatchObject({
        state: 'unknown',
        reason: 'native_delivery_unknown',
      });
      recordHandoffTransport(ctx, turn.id, 'native_rejected');
      expect(await current()).toMatchObject({ state: 'failed', reason: 'native_rejected' });
    }
    expect((await current()).reply_at).toBeUndefined();
  },
);
