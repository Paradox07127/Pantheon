import { expect, it } from 'vitest';
import {
  id,
  type Delivery,
  type DeliveryDispatch,
  type Landing,
  type Review,
} from '@pantheon/domain';
import { Store } from '@pantheon/store';
import { user } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

async function project() {
  const f = await workbenchFixture();
  const delivery = f.store.insert<Delivery>('deliveries', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    root: f.source,
    title: 'Answer',
    branch: 'answer',
    target_branch: 'main',
    writer: 'writer',
    reviewer: 'fixture',
    created_at: 10,
  });
  const item = () =>
    f.control.needsYou(user, f.project.id).items.find((row) => row.delivery_id === delivery.id);
  const seen = (attentionId: string, revision: number) =>
    f.call(
      'delivery.attention.read',
      {
        project_id: delivery.project_id,
        delivery_id: delivery.id,
        attention_id: attentionId,
      },
      revision,
    );
  return { f, delivery, item, seen };
}

it('shows an uncertain dispatch in the project brief and persists a scoped acknowledgement', async () => {
  const { f, delivery, item, seen } = await project();
  const dispatch = f.store.insert<DeliveryDispatch>('delivery_dispatches', {
    id: id(),
    revision: 1,
    delivery_id: delivery.id,
    project_id: f.project.id,
    contract_version: 0,
    reviewer: 'fixture',
    requested_by: user.id,
    requested_at: 20,
    finished_at: 22,
    base_sha: 'a'.repeat(40),
    head_sha: 'b'.repeat(40),
    state: 'unknown',
  });
  const first = item()!;
  expect(first).toMatchObject({
    delivery_attention: 'delivery_unknown',
    created_at: 22,
    delivery_title: 'Answer',
  });
  const brief = f.control.projectBrief(user, f.project.id, 0);
  expect(brief.items.find((row) => row.kind === 'decisions')).toMatchObject({
    ref: { kind: 'delivery', id: delivery.id },
    top: { source: first.source },
  });
  expect(f.control.needsYou(user, id()).items).toHaveLength(0);
  expect(() =>
    f.call(
      'delivery.attention.read',
      {
        project_id: f.project.id,
        delivery_id: delivery.id,
        attention_id: first.source.id,
      },
      first.source.revision,
      { id: 'personal:test', role: 'personal' },
    ),
  ).toThrow();
  expect(() => seen(first.source.id, 99)).toThrow();
  expect(seen(first.source.id, first.source.revision)).toMatchObject({
    attention_id: first.source.id,
  });
  seen(first.source.id, first.source.revision);
  f.store.pruneEvents(f.store.cursor() + 1);
  await f.restart();
  expect(item()).toBeUndefined();
  expect(f.store.must<DeliveryDispatch>('delivery_dispatches', dispatch.id).state).toBe('unknown');
  const reopened = new Store(f.store.file);
  try {
    expect(reopened.db.prepare('SELECT count(*) AS n FROM delivery_attention_reads').get()?.n).toBe(
      1,
    );
  } finally {
    reopened.close();
  }
});

it('stops offering to land once a read of the delivery finds the branch moved past the reviewed head', async () => {
  const { f, delivery, item } = await project();
  git(f.source, 'branch', 'answer');
  const reviewed = String(git(f.source, 'rev-parse', 'answer')).trim();
  f.store.insert<Review>('reviews', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    delivery_id: delivery.id,
    range: { source: 'delivery', from_sha: reviewed, to_sha: reviewed },
    started_at: 30,
    ended_at: 40,
    runtimes: ['fixture'],
    findings: [],
    round: 1,
    verdicts: [{ runtime: 'fixture', verdict: 'pass', summary: '', at: 40 }],
    state: 'completed',
    session_ids: [],
  });
  await f.control.deliveryRead(user, delivery.id);
  expect(item()?.delivery_attention).toBe('ready_to_land');
  git(f.source, 'checkout', '-q', 'answer');
  writeFileSync(path.join(f.source, 'later.txt'), 'later\n');
  git(f.source, 'add', 'later.txt');
  git(f.source, 'commit', '-q', '-m', 'Later change');
  git(f.source, 'checkout', '-q', 'main');
  expect(item()?.delivery_attention).toBe('ready_to_land');
  await f.control.deliveryRead(user, delivery.id);
  expect(item()).toBeUndefined();
});

it('replaces a reviewed alert with a later gate and landing receipt without dismissing either prematurely', async () => {
  const { f, delivery, item, seen } = await project();
  const review = f.store.insert<Review>('reviews', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    delivery_id: delivery.id,
    started_at: 30,
    ended_at: 40,
    runtimes: ['fixture'],
    findings: [],
    round: 1,
    verdicts: [{ runtime: 'fixture', verdict: 'pass', summary: '', at: 40 }],
    state: 'completed',
    session_ids: [],
  });
  const passed = item()!;
  expect(passed.delivery_attention).toBe('ready_to_land');
  const job = f.store.insert<Landing>('landings', {
    id: id(),
    revision: 1,
    root: delivery.root,
    branch: delivery.branch,
    target_branch: delivery.target_branch,
    project_id: f.project.id,
    delivery_id: delivery.id,
    delivery_review_id: review.id,
    workspace_id: id(),
    state: 'queued',
    queued_at: 41,
  });
  expect(item()).toBeUndefined();
  const blocked = f.store.update<Landing>(
    'landings',
    {
      ...job,
      state: 'blocked',
      reason: 'gate_failed',
      finished_at: 50,
    },
    job.revision,
  );
  const failed = item()!;
  expect(failed.delivery_attention).toBe('gate_failed');
  expect(() => seen(passed.source.id, passed.source.revision)).toThrow();
  seen(failed.source.id, failed.source.revision);
  expect(item()).toBeUndefined();
  f.store.insert<Landing>('landings', {
    ...blocked,
    id: id(),
    revision: 1,
    state: 'landed',
    queued_at: 60,
    finished_at: 70,
    to_sha: 'a'.repeat(40),
  });
  expect(item()).toMatchObject({ delivery_attention: 'landed', created_at: 70 });
});
