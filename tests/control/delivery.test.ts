import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { Control } from '@pantheon/control';
import { id, type Delivery, type Review, type Landing } from '@pantheon/domain';
import { command } from '@pantheon/protocol';
import { ArtifactFiles, Store, migrations } from '@pantheon/store';
import { requireDeliveryContract } from '../../packages/control/src/delivery-contract.js';
import { user } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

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
  const landing = (d: Delivery, head: string, target: string, patch: Partial<Landing> = {}) =>
    f.store.insert<Landing>('landings', {
      id: id(),
      revision: 1,
      project_id: f.project.id,
      root: f.source,
      branch: 'work',
      target_branch: 'main',
      workspace_id: id(),
      delivery_id: d.id,
      source_head_sha: head,
      delivery_target_sha: target,
      state: 'queued',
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
    landing,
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

it('rejects foreign roots, role impersonation, aliases and unavailable local branches', async () => {
  const { f, input } = await setup();
  const create = (updates: Record<string, unknown>) =>
    f.call('delivery.create', { ...input, ...updates });
  for (const changes of [
    { writer: input.reviewer },
    { branch: 'main' },
    { branch: 'refs/heads/work' },
    { branch: 'main~0' },
    { branch: 'missing' },
    { root: f.root },
    { reviewer: 'unregistered' },
  ])
    await expect(Promise.resolve().then(() => create(changes))).rejects.toHaveProperty('code');
  const agent = {
    id: 'session:outside',
    role: 'writer' as const,
    session_id: 'outside',
    project_id: f.project.id,
  };
  await expect(
    Promise.resolve().then(() => f.call('delivery.create', input, null, agent)),
  ).rejects.toHaveProperty('code', 'permission_denied');
  await expect(
    Promise.resolve().then(() => f.control.deliveryRead(agent, 'missing')),
  ).rejects.toHaveProperty('code', 'permission_denied');
  expect(f.store.list('deliveries')).toHaveLength(0);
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

it('shows exact landing receipts, active gates, blocked code checks and the landed commit after deleting the branch', async () => {
  const { f, create, add, base, attempt, landing, read, gate } = await setup();
  const d = await create(),
    head = add('work', 'one.txt');
  const reviewed = attempt(d, base, head);
  await gate();
  const row = landing(d, head, base, {
    state: 'running',
    queued_at: 3,
    started_at: 4,
    gate_started_at: 5,
    delivery_review_id: reviewed.id,
  });
  expect(await read(d)).toMatchObject({
    stage: 'landing',
    next_actor: 'pantheon',
    can_land: false,
    landings: [{ review_id: reviewed.id, gate_started_at: 5, gate_finished_at: null }],
  });
  const blocked = f.store.update(
    'landings',
    {
      ...row,
      state: 'blocked' as const,
      reason: 'gate_failed',
      gate_finished_at: 6,
      gate_results: [
        {
          name: 'test',
          argv: ['test'],
          exit_code: 1,
          duration_ms: 1,
          timed_out: false,
          output: 'failed',
          failure_class: 'code' as const,
        },
      ],
    },
    row.revision,
  );
  expect(await read(d)).toMatchObject({
    stage: 'blocked',
    next_actor: d.writer,
    reason: 'gate_failed',
    can_land: true,
  });
  const other = await create();
  const otherRow = landing(other, head, base, { branch: 'refs/heads/work' });
  expect(await read(d)).toMatchObject({
    stage: 'blocked',
    reason: 'landing_already_running',
    can_land: false,
    landings: [{ id: blocked.id }],
  });
  f.store.update('landings', { ...otherRow, state: 'blocked' as const }, otherRow.revision);
  const done = landing(d, head, base, {
    state: 'landed',
    to_sha: head,
    finished_at: 8,
    delivery_review_id: reviewed.id,
  });
  git(f.source, 'branch', '-D', 'work');
  expect(await read(d)).toMatchObject({
    stage: 'landed',
    next_actor: null,
    review_id: reviewed.id,
    landings: [{ id: done.id, to_sha: head, ended_at: 8 }, { id: blocked.id }],
  });
});

it('distinguishes an unavailable branch, a detached target checkout and an externally integrated commit without its own receipt', async () => {
  const { f, create, add, base, attempt, read, gate } = await setup();
  const d = await create(),
    head = add('work', 'one.txt');
  attempt(d, base, head);
  await gate();
  git(f.source, 'switch', '--detach', '--quiet', 'main');
  expect(await read(d)).toMatchObject({
    stage: 'blocked',
    reason: 'detached_head',
    can_land: false,
  });
  git(f.source, 'switch', '--quiet', 'work');
  expect(await read(d)).toMatchObject({ stage: 'blocked', reason: 'checkout_target' });
  git(f.source, 'switch', '--quiet', 'main');
  git(f.source, 'merge', '--ff-only', 'work');
  expect(await read(d)).toMatchObject({
    stage: 'blocked',
    reason: 'head_in_target_without_landing',
    can_land: false,
    landings: [],
  });
  git(f.source, 'branch', '-d', 'work');
  expect(await read(d)).toMatchObject({
    stage: 'unavailable',
    head_sha: null,
    reason: 'source_branch_unavailable',
    can_land: false,
  });
});

it('shows an empty commit as writing until the registered range changes a file', async () => {
  const { f, create, read } = await setup();
  const d = await create();
  git(f.source, 'switch', '--quiet', 'work');
  git(f.source, 'commit', '--allow-empty', '--quiet', '-m', 'No file edits');
  expect(await read(d)).toMatchObject({
    stage: 'writing',
    reason: 'no_changed_files',
    can_review: false,
  });
});

it('retains a running review on its original commit and hands the updated range to the reviewer after completion', async () => {
  const { f, create, add, base, attempt, read } = await setup();
  const d = await create();
  const original = add('work', 'original.txt');
  const running = attempt(d, base, original, {
    state: 'running',
    ended_at: undefined,
    verdicts: [],
  });
  const revised = add('work', 'followup.txt');
  expect(await read(d)).toMatchObject({
    stage: 'reviewing',
    reason: 'reviewing_previous_range',
    head_sha: revised,
    can_review: false,
    can_land: false,
    reviews: [{ id: running.id, head_sha: original, ended_at: null }],
  });
  f.store.update<Review>(
    'reviews',
    {
      ...running,
      state: 'completed',
      ended_at: 10,
      verdicts: [{ runtime: d.reviewer, verdict: 'pass', summary: 'First commit passed', at: 9 }],
    },
    running.revision,
  );
  expect(await read(d)).toMatchObject({
    stage: 'review',
    reason: 'new_commits_need_review',
    next_actor: d.reviewer,
    can_review: true,
    can_land: false,
    review_id: null,
    reviews: [{ id: running.id, head_sha: original, complete_pass: true, ended_at: 10 }],
  });
});

it('upgrades a pre-delivery database without attaching historical unowned rows', async () => {
  const { f } = await setup();
  const file = path.join(f.root, 'legacy.sqlite');
  const previous = new Store(file, undefined, {
    migrations: migrations.filter((migration) => migration.version <= 22),
  });
  previous.insert('reviews', { id: 'original', revision: 1, project_id: f.project.id });
  previous.close();
  const upgraded = new Store(file);
  try {
    expect(upgraded.list('deliveries')).toEqual([]);
    expect(upgraded.get('reviews', 'original')).not.toHaveProperty('delivery_id');
    expect(upgraded.db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
  } finally {
    upgraded.close();
  }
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

it('keeps legacy and past-version passes readable but requires a fresh review of the accepted contract on the same commits', async () => {
  const { f, create, add, base, attempt, read, gate, landing } = await setup();
  const legacy = await create();
  expect(requireDeliveryContract(legacy)).toBe(0);
  const head = add('work', 'contract.txt');
  const original = attempt(legacy, base, head);
  await gate();
  expect(await read(legacy)).toMatchObject({ can_land: true, review_id: original.id });
  const revised = f.call<Delivery>(
    'delivery.contract.update',
    { delivery_id: legacy.id, criteria: ['The header is present'], focus: 'Exports' },
    legacy.revision,
  );
  expect(await read(legacy)).toMatchObject({
    reason: 'delivery_contract_unaccepted',
    can_land: false,
    reviews: [{ complete_pass: true }],
  });
  const accepted = f.call<Delivery>(
    'delivery.contract.accept',
    { delivery_id: legacy.id, version: 1 },
    revised.revision,
  );
  expect(await read(legacy)).toMatchObject({
    stage: 'review',
    reason: 'delivery_contract_changed',
    review_id: null,
    can_land: false,
  });
  const current = attempt(accepted, base, head, {
    delivery_contract_version: 1,
    refs: { base: 'main', head: 'work', focus: 'Exports' },
  });
  expect(await read(legacy)).toMatchObject({
    stage: 'land',
    can_land: true,
    review_id: current.id,
    reviews: [{ contract_version: 1, complete_pass: true }, { complete_pass: true }],
  });
  const queued = landing(accepted, head, base, {
    delivery_contract_version: 1,
    delivery_review_id: current.id,
  });
  const edit = () =>
    f.call(
      'delivery.contract.update',
      { delivery_id: legacy.id, criteria: ['Renamed'] },
      accepted.revision,
    );
  expect(edit).toThrow('locked');
  f.store.update(
    'landings',
    { ...queued, state: 'landed' as const, to_sha: head },
    queued.revision,
  );
  expect(edit).toThrow('locked');
  expect(await read(accepted)).toMatchObject({
    stage: 'landed',
    landings: [{ contract_version: 1, review_id: current.id }],
  });
});

it('retains all contract versions and the exact old signature across event pruning and restart', async () => {
  const { f, create, read } = await setup();
  let d = await create({ criteria: ['First'] });
  d = f.call<Delivery>('delivery.contract.accept', { delivery_id: d.id, version: 1 }, d.revision);
  const signed = d.contract;
  for (let v = 2; v <= 18; v++)
    d = f.call<Delivery>(
      'delivery.contract.update',
      { delivery_id: d.id, criteria: [String(v)] },
      d.revision,
    );
  f.store.pruneEvents(Number.MAX_SAFE_INTEGER);
  await f.restart();
  const view = await read(d);
  expect(view.contract_history?.map((c) => c.version)).toEqual(
    Array.from({ length: 18 }, (_, i) => 18 - i),
  );
  expect(view.contract_history?.at(-1)).toEqual(signed);
  expect(view.delivery).not.toHaveProperty('previous_contracts');
  expect(d).not.toHaveProperty('previous_contracts');
});

it.each(['update', 'accept'] as const)(
  'commits only the first competing command on two connections when %s arrives first',
  async (first) => {
    const { f, create } = await setup();
    const draft = await create({ criteria: ['Original scope'] });
    const peerStore = new Store(f.store.file);
    const peer = new Control(peerStore, new ArtifactFiles(path.join(f.root, 'peer-artifacts')), [
      f.adapter,
    ]);
    try {
      const accept = () =>
        peer.execute(
          user,
          command(
            user.id,
            'delivery.contract.accept',
            { delivery_id: draft.id, version: 1 },
            draft.revision,
          ),
        );
      const update = () =>
        f.call(
          'delivery.contract.update',
          { delivery_id: draft.id, criteria: ['Changed scope'] },
          draft.revision,
        );
      const ops = first === 'accept' ? [accept, update] : [update, accept];
      const [won, lost] = await Promise.allSettled(ops.map((run) => Promise.resolve().then(run)));
      expect(won).toMatchObject({ status: 'fulfilled' });
      expect(lost).toMatchObject({ status: 'rejected', reason: { code: 'revision_conflict' } });
      const final = await peer.deliveryRead(user, draft.id);
      expect(final.delivery.revision).toBe(2);
      expect(final.delivery.contract?.version).toBe(first === 'accept' ? 1 : 2);
      expect(!!final.delivery.contract?.accepted).toBe(first === 'accept');
    } finally {
      await peer.shutdown();
      peerStore.close();
    }
  },
);
