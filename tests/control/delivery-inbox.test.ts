import { expect, it } from 'vitest';
import {
  id,
  type Delivery,
  type DeliveryCoordinator,
  type DeliveryDispatch,
  type Landing,
} from '@pantheon/domain';
import {
  advanceDeliveryInbox,
  coordinatorOpenDecisions,
} from '../../packages/control/dist/delivery-inbox.js';
import { advanceDeliveryCoordinator } from '../../packages/control/dist/delivery-coordinator.js';
import { queueCoordinatorTurn } from '../../packages/control/dist/session.js';
import { user } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

it('keeps scoped decisions across multiple transitions before the next tick, pruning, independent read and user resolution', async () => {
  const f = await workbenchFixture(),
    project = f.project.id;
  const query = (before?: number, limit = 100) =>
    f.control.projectDeliveryInbox(user, { project_id: project, status: 'all', before, limit });
  expect(query().coordinator).toBeNull();
  const config = f.call<DeliveryCoordinator>('delivery.coordinator.set', {
    project_id: project,
    name: 'Build steward',
  });
  git(f.source, 'branch', 'work');
  const d = f.store.insert<Delivery>('deliveries', {
    id: id(),
    revision: 1,
    title: 'Parser',
    root: f.source,
    branch: 'work',
    target_branch: 'main',
    writer: 'codex',
    reviewer: 'claude',
    created_at: 5,
    project_id: project,
  });
  const old = f.store.insert<DeliveryDispatch>('delivery_dispatches', {
    id: id(),
    revision: 1,
    project_id: project,
    delivery_id: d.id,
    contract_version: 0,
    reviewer: 'claude',
    requested_by: user.id,
    requested_at: 10,
    finished_at: 11,
    base_sha: 'a'.repeat(40),
    head_sha: 'a'.repeat(40),
    state: 'unknown',
    reason: 'delivery_unknown',
  });
  const land = f.store.insert<Landing>('landings', {
    id: id(),
    revision: 1,
    project_id: project,
    delivery_id: d.id,
    root: d.root,
    branch: d.branch,
    target_branch: d.target_branch,
    workspace_id: 'owned',
    delivery_contract_version: 0,
    state: 'blocked',
    reason: 'gate_failed',
    queued_at: 12,
    finished_at: 14,
  });
  f.store.pruneEvents(f.store.cursor() + 1);
  await f.restart();
  await Promise.all([
    advanceDeliveryInbox(f.control['ctx']),
    advanceDeliveryInbox(f.control['ctx']),
  ]);
  const all = query().items;
  expect(all).toHaveLength(2);
  expect(all.find((x) => x.source_id === old.id)).toMatchObject({
    status: 'superseded',
    kind: 'delivery_unknown',
  });
  const gate = all.find((x) => x.source_id === land.id)!;
  expect(gate).toMatchObject({ status: 'open', kind: 'gate_failed', landing_id: land.id });
  const first = query(undefined, 1),
    second = query(first.next_cursor!, 1);
  expect(first.has_more).toBe(true);
  expect(second.has_more).toBe(false);
  expect(first.items[0]!.id).not.toBe(second.items[0]!.id);
  expect(() =>
    f.control.projectDeliveryInbox({ id: 'other-owner', role: 'user' }, { project_id: project }),
  ).toThrow();
  expect(() =>
    f.control.projectDeliveryInbox({ id: 'agent', role: 'personal' }, { project_id: project }),
  ).toThrow();
  const att = f.control.needsYou(user, project).items.find((x) => x.delivery_id === d.id)!;
  f.call(
    'delivery.attention.read',
    { project_id: project, delivery_id: d.id, attention_id: att.source.id },
    att.source.revision,
  );
  expect(query().items.find((x) => x.id === gate.id)?.read_at).toBeUndefined();
  f.call('delivery.inbox.done', { project_id: project, decision_id: gate.id }, gate.revision);
  expect(query().items.find((x) => x.id === gate.id)).toMatchObject({
    status: 'done',
    resolved_by: { kind: 'user', id: user.id },
  });
  expect(coordinatorOpenDecisions(f.control['ctx'], config, 10)).toHaveLength(0);
  expect(f.store.must<Landing>('landings', land.id).state).toBe('blocked');
});

it('bounds scope, preserves the owner and name, and excludes out-of-scope work before pagination', async () => {
  const f = await workbenchFixture(),
    project = f.project.id;
  git(f.source, 'branch', 'one');
  git(f.source, 'branch', 'two');
  const work = (branch: string) =>
    f.store.insert<Delivery>('deliveries', {
      id: id(),
      revision: 1,
      title: branch,
      root: f.source,
      branch,
      target_branch: 'main',
      writer: 'codex',
      reviewer: 'claude',
      created_at: 1,
      project_id: project,
      contract: {
        version: 1,
        criteria: ['Works'],
        revised_at: 1,
        accepted: { by: user.id, at: 2 },
      },
    });
  const a = work('one'),
    b = work('two');
  const config = f.call<DeliveryCoordinator>('delivery.coordinator.set', {
    project_id: project,
    name: 'Steward',
    delivery_ids: [a.id],
  });
  await advanceDeliveryInbox(f.control['ctx']);
  expect(coordinatorOpenDecisions(f.control['ctx'], config, 10).map((x) => x.delivery_id)).toEqual([
    a.id,
  ]);
  const next = f.call<DeliveryCoordinator>(
    'delivery.coordinator.set',
    { project_id: project, name: 'Steward', delivery_ids: [b.id] },
    config.revision,
  );
  await advanceDeliveryInbox(f.control['ctx']);
  expect(coordinatorOpenDecisions(f.control['ctx'], config, 10)).toEqual([]);
  expect(
    f.control
      .projectDeliveryInbox(user, { project_id: project, status: 'all' })
      .items.map((d) => d.delivery_id),
  ).toEqual([b.id]);
  expect(next.scope_generation).toBe(config.scope_generation + 1);
});

it('offers decisions from a batch cancelled by new wake rules to the next batch', async () => {
  const f = await workbenchFixture(),
    project = f.project.id,
    ctx = f.control['ctx'];
  const profile = f.call<DeliveryCoordinator>('delivery.coordinator.set', {
    project_id: project,
    name: 'Build steward',
  });
  git(f.source, 'branch', 'work');
  const d = f.store.insert<Delivery>('deliveries', {
    id: id(),
    revision: 1,
    title: 'Parser',
    root: f.source,
    branch: 'work',
    target_branch: 'main',
    writer: 'codex',
    reviewer: 'claude',
    created_at: 5,
    project_id: project,
  });
  f.store.insert<Landing>('landings', {
    id: id(),
    revision: 1,
    project_id: project,
    delivery_id: d.id,
    root: d.root,
    branch: d.branch,
    target_branch: d.target_branch,
    workspace_id: 'owned',
    delivery_contract_version: 0,
    state: 'blocked',
    reason: 'gate_failed',
    queued_at: 12,
    finished_at: 14,
  });
  await advanceDeliveryInbox(ctx);
  const binding = f.call<{ generation: number }>('delivery.coordinator.bind', {
    project_id: project,
    runtime: f.adapter.name,
  });
  const authorize = (min_interval_seconds: number, revision: number | null) =>
    f.call<{ revision: number }>(
      'delivery.coordinator.policy',
      {
        project_id: project,
        settings: {
          expected_binding_generation: binding.generation,
          expected_scope_generation: profile.scope_generation,
          expires_at: f.store.now() + 3_600_000,
          max_turns_per_day: 1,
          min_interval_seconds,
        },
      },
      revision,
    );
  const policy = authorize(5, null);
  advanceDeliveryCoordinator(ctx, (session, input, batchId) =>
    queueCoordinatorTurn(ctx, session, input, batchId),
  );
  const open = () => coordinatorOpenDecisions(ctx, profile, 10, binding.generation);
  expect(open()).toHaveLength(0);
  authorize(60, policy.revision);
  expect(open()).toHaveLength(1);
});
