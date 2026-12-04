import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { id, type Delivery, type Review } from '@pantheon/domain';
import { command } from '@pantheon/protocol';
import { Store } from '@pantheon/store';
import { requireDeliveryContract } from '../../packages/control/src/delivery-contract.js';
import { user } from '../helpers.js';
import { botSession, git, workbenchFixture } from './workbench-fixture.js';

async function setup() {
  const f = await workbenchFixture();
  f.control.adapters.set('second-runtime', f.adapter);
  git(f.source, 'branch', 'work');
  const input = {
    project_id: f.project.id,
    root: f.source,
    branch: 'work',
    target_branch: 'main',
    writer: f.adapter.name,
    reviewer: 'second-runtime',
    title: 'Ship the export',
  };
  const create = (contract: { criteria?: string[]; focus?: string } = {}) =>
    f.call<Promise<Delivery>>('delivery.create', { ...input, ...contract });
  const add = (branch: string, file: string) => {
    git(f.source, 'switch', '--quiet', branch);
    writeFileSync(path.join(f.source, file), file + '\n');
    git(f.source, 'add', '--', file);
    git(f.source, 'commit', '--quiet', '-m', file);
    const head = git(f.source, 'rev-parse', 'HEAD');
    git(f.source, 'switch', '--quiet', 'main');
    return head;
  };
  const read = (d: Delivery) => f.control.deliveryRead(user, d.id);
  const attempt = (d: Delivery, base: string, head: string, patch: Partial<Review> = {}) =>
    f.store.insert<Review>('reviews', {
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
      ...patch,
    });
  const gate = () =>
    f.call(
      'project.gate.set',
      {
        project_id: f.project.id,
        root: f.source,
        commands: [{ name: 'tests', argv: ['node', '--version'] }],
      },
      f.project.revision,
    );
  return {
    f,
    input,
    create,
    add,
    attempt,
    read,
    gate,
    base: git(f.source, 'rev-parse', 'main'),
  };
}

it('keeps an explicitly identified work item across reopen and command replay', async () => {
  const { f, input } = await setup();
  const request = command(user.id, 'delivery.create', input);
  const created = (await f.control.execute(user, request)) as Delivery;
  const replay = await f.control.execute(user, { ...request, command_id: id() });
  expect(replay).toEqual(created);
  expect(f.store.kindEvents(f.project.id, ['delivery.created'])).toHaveLength(1);
  const reopened = new Store(f.store.file);
  try {
    expect(reopened.get('deliveries', created.id)).toEqual(created);
  } finally {
    reopened.close();
  }
  await f.restart();
  expect(await f.control.projectDeliveries(user, f.project.id)).toMatchObject([
    { delivery: created, stage: 'writing', next_actor: input.writer, can_land: false },
  ]);
  expect(await f.control.deliveryRead(user, created.id)).toEqual(
    (await f.control.projectDeliveries(user, f.project.id))[0],
  );
});

it('follows fix and re-review on the exact range, keeping other work and partial reviews out of the landing decision', async () => {
  const { create, add, base, attempt, read, gate } = await setup();
  const d = await create(),
    other = await create();
  const first = add('work', 'one.txt');
  attempt(other, base, first);
  expect(await read(d)).toMatchObject({
    stage: 'review',
    review_id: null,
    reviews: [],
    head_sha: first,
    can_review: true,
  });
  const failed = attempt(d, base, first, {
    verdicts: [{ runtime: d.reviewer, verdict: 'fail', summary: 'Fix the parser', at: 1 }],
  });
  expect(await read(d)).toMatchObject({
    stage: 'fix',
    next_actor: d.writer,
    review_id: failed.id,
    can_land: false,
  });
  const fixed = add('work', 'repair.txt');
  attempt(d, base, fixed, { refs: { base: 'main', head: 'work', paths: ['one.txt'] } });
  expect(await read(d)).toMatchObject({
    stage: 'review',
    reason: 'full_review_required',
    can_land: false,
    review_id: null,
  });
  const pass = attempt(d, base, fixed);
  expect(await read(d)).toMatchObject({
    stage: 'blocked',
    reason: 'no_gate_commands',
    can_land: false,
  });
  await gate();
  const moved = add('main', 'other-work.txt');
  expect(await read(d)).toMatchObject({
    stage: 'land',
    base_sha: base,
    target_sha: moved,
    head_sha: fixed,
    review_id: pass.id,
    can_land: true,
  });
  attempt(d, base, fixed, { refs: { base: 'main', head: 'work', paths: ['repair.txt'] } });
  expect(await read(d)).toMatchObject({ can_land: false, review_id: null });
  const retry = attempt(d, base, fixed, { state: 'failed', verdicts: [] });
  expect(await read(d)).toMatchObject({
    stage: 'review',
    reason: 'review_failed',
    review_id: retry.id,
    can_land: false,
  });
});

it('signs the displayed draft once, rejects stale edits and restores signed history after reopening', async () => {
  const { f, create, read } = await setup();
  const draft = await create({ criteria: ['  The export includes a header  '], focus: 'CSV' });
  const initial = draft.contract!;
  expect(initial).toMatchObject({
    version: 1,
    criteria: ['The export includes a header'],
    focus: 'CSV',
  });
  expect(() => requireDeliveryContract(draft)).toThrow('Accept the current delivery contract');
  expect(await read(draft)).toMatchObject({
    stage: 'blocked',
    next_actor: 'user',
    reason: 'delivery_contract_unaccepted',
    can_land: false,
    can_review: false,
    contract_history: [initial],
  });
  const sign = command(
    user.id,
    'delivery.contract.accept',
    { delivery_id: draft.id, version: 1 },
    draft.revision,
  );
  const accepted = f.control.execute(user, sign) as Delivery;
  expect(requireDeliveryContract(accepted)).toBe(1);
  expect(accepted.contract?.accepted).toMatchObject({ by: user.id, at: expect.any(Number) });
  const revise = (revision: number | null, input: Record<string, unknown> = {}) =>
    f.call<Delivery>(
      'delivery.contract.update',
      { delivery_id: draft.id, criteria: ['Empty exports retain their header'], ...input },
      revision,
    );
  for (const stale of [draft.revision, null])
    expect(() => revise(stale)).toThrow('current aggregate revision');
  expect(() => revise(accepted.revision, { criteria: ['  '] })).toThrow();
  const revised = revise(accepted.revision);
  expect(revised.contract).toMatchObject({ version: 2, focus: 'CSV' });
  expect(revised.contract?.accepted).toBeUndefined();
  expect(() =>
    f.call('delivery.contract.accept', { delivery_id: draft.id, version: 1 }, revised.revision),
  ).toThrow('current contract version');
  expect(f.control.execute(user, { ...sign, command_id: id() })).toEqual(accepted);
  expect(() =>
    f.call('delivery.contract.accept', { delivery_id: draft.id, version: 2 }, revised.revision, {
      id: 'agent',
      role: 'reviewer',
      session_id: 'test',
      project_id: draft.project_id,
    }),
  ).toThrow();
  expect(() =>
    f.call(
      'delivery.contract.accept',
      { delivery_id: draft.id, version: 2 },
      revised.revision,
      botSession(f, ['read', 'channel', 'delivery']).principal,
    ),
  ).toThrow('Only the bot that owns this delivery');
  const noFocus = revise(revised.revision, { focus: null });
  expect(noFocus.focus).toBeUndefined();
  const unchanged = revise(noFocus.revision);
  expect(unchanged.revision).toBe(noFocus.revision);
  await f.restart();
  expect(await read(draft)).toMatchObject({
    delivery: { revision: noFocus.revision },
    contract_history: [noFocus.contract, revised.contract, accepted.contract],
  });
  expect(f.store.kindEvents(draft.project_id, ['delivery.contract.accepted'])).toHaveLength(1);
  expect(f.store.kindEvents(draft.project_id, ['delivery.contract.updated'])).toHaveLength(2);
});
