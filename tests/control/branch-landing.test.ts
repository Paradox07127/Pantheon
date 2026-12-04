import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Delivery, Landing, Principal, Project, Review, Workspace } from '@pantheon/domain';
import * as landingRecords from '../../packages/control/dist/project-landings.js';
import { startWorkspaceProvisioning } from '../../packages/control/dist/provisioning.js';
import * as validation from '../../packages/control/dist/validation-executor.js';
import { eventually, insideSandbox, user } from '../helpers.js';
import { botSession, git, workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;
type Gate = { name: string; argv: string[] };

const passes: Gate = {
  name: 'Passes',
  argv: [process.execPath, '-e', "process.stdout.write('ok')"],
};

async function setGate(f: Fixture, commands: Gate[]) {
  await f.call<Project>(
    'project.gate.set',
    { project_id: f.project.id, root: f.source, commands },
    f.store.must<Project>('projects', f.project.id).revision,
  );
}

/** A project whose source repository names the user who rebases and commits onto it. */
async function landFixture(gates: Gate[] = [passes]) {
  const f = await workbenchFixture();
  git(f.source, 'config', 'user.name', 'Source User');
  git(f.source, 'config', 'user.email', 'source@example.invalid');
  if (gates.length) await setGate(f, gates);
  return f;
}

function commit(repository: string, name: string, contents: string) {
  mkdirSync(path.dirname(path.join(repository, name)), { recursive: true });
  writeFileSync(path.join(repository, name), contents);
  git(repository, 'add', '--', name);
  git(repository, 'commit', '--quiet', '-m', `Update ${name}`);
  return git(repository, 'rev-parse', 'HEAD');
}

/** Makes the branch from `from` with one commit per file, returns its tip and checks main out again. */
function branch(f: Fixture, name: string, files: [string, string][], from = 'main') {
  git(f.source, 'checkout', '--quiet', '-b', name, from);
  for (const [file, contents] of files) commit(f.source, file, contents);
  git(f.source, 'checkout', '--quiet', 'main');
  return git(f.source, 'rev-parse', name);
}

const land = (f: Fixture, input: Record<string, unknown> = {}, principal: Principal = user) =>
  (async () =>
    f.call<Promise<Landing>>(
      'project.land',
      { root: f.source, branch: 'feature', ...input },
      null,
      principal,
    ))();

const row = (f: Fixture, id: string) => f.store.must<Landing>('landings', id);

async function ended(f: Fixture, id: string): Promise<Landing> {
  await eventually(
    () => ['landed', 'no_changes', 'blocked'].includes(row(f, id).state),
    () => f.control.tick(),
    20000,
  );
  return row(f, id);
}

const removalsQueued = (f: Fixture) =>
  (
    f.store.db.prepare("SELECT payload FROM outbox WHERE kind='workspace.remove'").all() as {
      payload: string;
    }[]
  ).map((job) => (JSON.parse(job.payload) as { workspace_id: string }).workspace_id);

function requestBranchReview(
  f: Fixture,
  id: string,
  head: string,
  from_sha: string,
  to_sha: string,
) {
  const review = f.store.insert<Review>('reviews', {
    id,
    revision: 1,
    project_id: f.project.id,
    refs: { base: 'main', head },
    range: { source: f.project.roots[0]!, from_sha, to_sha },
    state: 'completed',
    round: 1,
    findings: [],
    session_ids: [],
    runtimes: ['reviewer'],
  });
  f.store.event('review.requested', review, f.project.id, review);
}

async function runQueuedLandings(f: Fixture, ...landings: Landing[]) {
  const ctx = f.control['ctx'];
  for (const landing of landings) startWorkspaceProvisioning(ctx, landing.workspace_id);
  await Promise.all(ctx.completions);
  await f.control.tick();
  await Promise.all(ctx.completions);
}

it('counts reviews after recovering a landing that already fast-forwarded the target', async () => {
  const f = await landFixture();
  vi.spyOn(validation, 'runValidationCommand').mockResolvedValue(passedGate());
  const base = git(f.source, 'rev-parse', 'main');
  const tip = branch(f, 'feature', [['feature.txt', 'feature']]);
  requestBranchReview(f, 'feature-review', 'feature', base, tip);
  const started = await land(f);
  vi.spyOn(landingRecords, 'insertLandingRecord').mockImplementationOnce(() => {
    f.control['ctx'].closing = true;
    throw new Error('Interrupted before recording the landing');
  });
  await expect(runQueuedLandings(f, started)).rejects.toThrow(
    'Interrupted before recording the landing',
  );
  expect(git(f.source, 'rev-parse', 'main')).toBe(tip);
  expect(row(f, started.id)).toMatchObject({ state: 'running', landing: { from_sha: base } });

  await f.restart();
  await runQueuedLandings(f);
  expect(f.control.projectLandingsRead(user, { project_id: f.project.id }).landings).toMatchObject([
    { id: started.id, state: 'landed', landed_sha: tip, review_rounds: 1 },
  ]);
});

it.skipIf(insideSandbox)(
  'lands a branch no session owns through the gate and fast-forwards the checked-out branch',
  async () => {
    const f = await landFixture();
    const base = git(f.source, 'rev-parse', 'main');
    const tip = branch(f, 'feature', [['feature.txt', 'feature\n']]);
    const started = await land(f);
    expect(started).toMatchObject({ state: 'queued', branch: 'feature', target_branch: 'main' });
    const done = await ended(f, started.id);
    expect(done).toMatchObject({
      state: 'landed',
      from_sha: base,
      to_sha: tip,
      gate_results: [expect.objectContaining({ name: 'Passes', exit_code: 0 })],
    });
    expect(done.gate_started_at).toBeGreaterThanOrEqual(done.started_at!);
    expect(done.gate_started_at).toBeLessThanOrEqual(done.finished_at!);
    expect(done.gate_finished_at).toBeGreaterThanOrEqual(done.gate_started_at!);
    expect(done.gate_finished_at).toBeLessThanOrEqual(done.finished_at!);
    expect(done.landing).toBeUndefined();
    expect(git(f.source, 'rev-parse', 'main')).toBe(tip);
    expect(git(f.source, 'rev-parse', 'feature')).toBe(tip);
    expect(git(f.source, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
    expect(removalsQueued(f)).toContain(done.workspace_id);
    expect(f.control.landingRead(user, started.id)).toEqual(row(f, started.id));
  },
);

it.skipIf(insideSandbox)(
  'blocks a branch whose gate fails with the failing output and leaves the root as it was',
  async () => {
    const f = await landFixture([
      {
        name: 'Always fails',
        argv: [process.execPath, '-e', "process.stderr.write('gate broke'); process.exit(3)"],
      },
    ]);
    const base = git(f.source, 'rev-parse', 'main');
    const tip = branch(f, 'feature', [['feature.txt', 'feature\n']]);
    for (const head of ['feature', 'refs/heads/feature', 'other'])
      f.store.insert<Review>('reviews', {
        id: head,
        revision: 1,
        project_id: f.project.id,
        refs: { base: 'main', head },
        range: {
          source: f.project.roots[0]!,
          from_sha: base,
          to_sha: head === 'other' ? base : tip,
        },
        state: 'completed',
        round: 1,
        findings: [],
        session_ids: [],
        runtimes: ['one', 'two'],
      });
    const done = await ended(f, (await land(f)).id);
    expect(done).toMatchObject({ state: 'blocked', reason: 'gate_failed' });
    expect(
      f.control.projectLandingsRead(user, { project_id: f.project.id }).landings,
    ).toMatchObject([
      {
        id: done.id,
        branch: 'feature',
        state: 'blocked',
        reason: 'gate_failed',
        ended_at: done.finished_at,
        landed_sha: null,
        review_rounds: 2,
        gate_runs: 1,
        first_gate_passed: false,
      },
    ]);
    expect(done.gate_results).toEqual([
      expect.objectContaining({ name: 'Always fails', exit_code: 3 }),
    ]);
    expect(done.gate_results![0]!.output).toContain('gate broke');
    expect(git(f.source, 'rev-parse', 'main')).toBe(base);
    expect(git(f.source, 'status', '--porcelain')).toBe('');
  },
);

it.skipIf(insideSandbox)(
  'rebases a branch onto a target that moved on and keeps the history linear',
  async () => {
    const f = await landFixture();
    branch(f, 'feature', [['feature.txt', 'feature\n']]);
    const moved = commit(f.source, 'other.txt', 'other\n');
    const done = await ended(f, (await land(f)).id);
    expect(done).toMatchObject({ state: 'landed', from_sha: moved });
    expect(git(f.source, 'rev-parse', 'main')).toBe(done.to_sha);
    expect(git(f.source, 'rev-parse', 'main~1')).toBe(moved);
    expect(git(f.source, 'rev-list', '--merges', 'main')).toBe('');
    expect(git(f.source, 'show', 'main:feature.txt')).toBe('feature');
    expect(git(f.source, 'show', 'main:other.txt')).toBe('other');
  },
);

it.skipIf(insideSandbox)('blocks a branch that conflicts with the target', async () => {
  const f = await landFixture();
  branch(f, 'feature', [['answer.txt', 'feature side\n']]);
  const moved = commit(f.source, 'answer.txt', 'main side\n');
  const done = await ended(f, (await land(f)).id);
  expect(done).toMatchObject({
    state: 'blocked',
    reason: 'rebase_conflict',
    conflicts: ['answer.txt'],
    conflict_commits: ['Update answer.txt'],
  });
  expect(git(f.source, 'rev-parse', 'main')).toBe(moved);
});

it('blocks a branch that changes agent configuration', async () => {
  const f = await landFixture();
  const base = git(f.source, 'rev-parse', 'main');
  branch(f, 'feature', [['.claude/settings.json', '{}\n']]);
  const done = await ended(f, (await land(f)).id);
  expect(done).toMatchObject({
    state: 'blocked',
    reason: 'protected_paths',
    conflicts: ['.claude/settings.json'],
  });
  expect(git(f.source, 'rev-parse', 'main')).toBe(base);
});

it.skipIf(insideSandbox)(
  'lands the commits as one commit with the message, though the branch merged the target in',
  async () => {
    const f = await landFixture();
    branch(f, 'feature', [
      ['feature.txt', 'feature\n'],
      ['second.txt', 'second\n'],
    ]);
    commit(f.source, 'other.txt', 'other\n');
    git(f.source, 'checkout', '--quiet', 'feature');
    git(f.source, 'merge', '--quiet', '--no-edit', '--no-ff', 'main');
    git(f.source, 'checkout', '--quiet', 'main');
    const moved = commit(f.source, 'third.txt', 'third\n');
    const tip = git(f.source, 'rev-parse', 'feature');
    const expected = git(f.source, 'merge-tree', '--write-tree', 'main', 'feature');
    const done = await ended(f, (await land(f, { message: 'Land the feature' })).id);
    expect(done).toMatchObject({ state: 'landed', from_sha: moved });
    expect(git(f.source, 'rev-list', '--count', `${moved}..main`)).toBe('1');
    expect(git(f.source, 'rev-parse', 'main~1')).toBe(moved);
    expect(git(f.source, 'log', '-1', '--format=%B', 'main')).toBe('Land the feature');
    expect(git(f.source, 'rev-parse', 'main^{tree}')).toBe(expected);
    expect(git(f.source, 'rev-parse', 'feature')).toBe(tip);
  },
);

it.skipIf(insideSandbox)(
  'keeps the commits of the branch it was cut from, after the target lost their squashed commit',
  async () => {
    const f = await landFixture();
    const base = git(f.source, 'rev-parse', 'main');
    branch(f, 'feature', [
      ['stacked.txt', 'first\n'],
      ['stacked.txt', 'second\n'],
    ]);
    branch(f, 'second', [['own.txt', 'own\n']], 'feature');
    expect(await ended(f, (await land(f, { message: 'Land the feature' })).id)).toMatchObject({
      state: 'landed',
    });
    git(f.source, 'reset', '--quiet', '--hard', base);
    const moved = commit(f.source, 'other.txt', 'other\n');
    const done = await ended(f, (await land(f, { branch: 'second' })).id);
    expect(done).toMatchObject({ state: 'landed', from_sha: moved });
    expect(git(f.source, 'show', 'main:stacked.txt')).toBe('second');
    expect(git(f.source, 'show', 'main:own.txt')).toBe('own');
    expect(git(f.source, 'show', 'main:other.txt')).toBe('other');
  },
);

const writer: Principal = { id: 'some-writer', role: 'writer' };

it.each<[string, (f: Fixture) => Promise<unknown>, string]>([
  [
    'a branch that looks like an option',
    (f) => land(f, { branch: `--output=${path.join(f.root, 'leaked')}` }),
    'invalid_input',
  ],
  [
    'a principal that is neither the user nor a bot',
    (f) => land(f, {}, writer),
    'permission_denied',
  ],
  [
    'a bot landing a branch outside a delivery',
    (f) => land(f, {}, botSession(f, ['read', 'channel', 'delivery', 'land']).principal),
    'permission_denied',
  ],
])('refuses %s and queues no other landing', async (_name, run, code) => {
  const f = await landFixture();
  branch(f, 'feature', [['feature.txt', 'feature\n']]);
  const error = await run(f).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toMatchObject({ code });
  expect(f.store.list<Landing>('landings')).toHaveLength(0);
  expect(f.store.list<Workspace>('workspaces')).toHaveLength(0);
});

function passedGate(): validation.ValidationResult {
  return {
    exit_code: 0,
    signal: null,
    duration_ms: 5,
    stdout: Buffer.alloc(0),
    stderr: Buffer.alloc(0),
    log: Buffer.alloc(0),
    tail: 'ok',
    timedOut: false,
    stdout_sha256: '',
    stderr_sha256: '',
    output_truncated: false,
  };
}

const cancel = (f: Fixture, landingId: string) =>
  f.call<Landing>('project.landing.cancel', { landing_id: landingId });

async function linkedDelivery(f: Fixture) {
  f.control.adapters.set('second-runtime', f.adapter);
  const target = git(f.source, 'rev-parse', 'main');
  const head = branch(f, 'feature', [['feature.txt', 'verified\n']]);
  const delivery = await f.call<Promise<Delivery>>('delivery.create', {
    project_id: f.project.id,
    root: f.source,
    branch: 'feature',
    target_branch: 'main',
    writer: f.adapter.name,
    reviewer: 'second-runtime',
    title: 'Change the feature',
  });
  const review = f.store.insert<Review>('reviews', {
    id: 'delivery-verdict',
    revision: 1,
    project_id: f.project.id,
    delivery_id: delivery.id,
    range: { source: f.source, from_sha: target, to_sha: head },
    refs: { base: 'refs/heads/main', head: 'refs/heads/feature' },
    round: 1,
    runtimes: [delivery.reviewer],
    verdicts: [
      {
        runtime: delivery.reviewer,
        verdict: 'pass',
        summary: 'Matches requirement',
        at: Date.now(),
      },
    ],
    state: 'completed',
    findings: [],
    session_ids: [],
  });
  return {
    head,
    target,
    delivery,
    review,
    input: { delivery_id: delivery.id, expected_head: head, expected_target: target },
  };
}

it.each(['main', 'feature'] as const)(
  'blocks linked landing when %s changes during its gate',
  async (moving) => {
    const f = await landFixture();
    const { input, head, target, review } = await linkedDelivery(f);
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gate = vi.spyOn(validation, 'runValidationCommand').mockImplementation(async () => {
      await wait;
      return passedGate();
    });
    const started = await land(f, input);
    expect(started).toMatchObject({
      delivery_id: input.delivery_id,
      delivery_review_id: review.id,
      source_head_sha: head,
      delivery_target_sha: target,
    });
    try {
      await eventually(
        () => gate.mock.calls.length === 1,
        () => f.control.tick(),
        10000,
      );
      git(f.source, 'switch', '--quiet', moving);
      const latest = commit(f.source, 'parallel.txt', 'changed while the gate ran\n');
      git(f.source, 'switch', '--quiet', 'main');
      release();
      const done = await ended(f, started.id);
      expect(done).toMatchObject({
        state: 'blocked',
        reason: moving === 'main' ? 'delivery_target_changed' : 'delivery_source_changed',
      });
      expect(git(f.source, 'rev-parse', 'main')).toBe(moving === 'main' ? latest : target);
      expect(gate).toHaveBeenCalledTimes(1);
    } finally {
      release();
    }
  },
);

it('ends a landing cancelled while its gate runs as cancelled and leaves the target where it was', async () => {
  const f = await landFixture();
  const base = git(f.source, 'rev-parse', 'main');
  branch(f, 'feature', [['feature.txt', 'feature\n']]);
  let release: () => void = () => {};
  const gate = vi.spyOn(validation, 'runValidationCommand').mockImplementation(async () => {
    await new Promise<void>((resolve) => (release = resolve));
    return passedGate();
  });
  const started = await land(f);
  await eventually(
    () => gate.mock.calls.length === 1,
    () => f.control.tick(),
    10000,
  );
  cancel(f, started.id);
  release();
  const done = await ended(f, started.id);
  expect(done).toMatchObject({ state: 'blocked', reason: 'cancelled' });
  expect(git(f.source, 'rev-parse', 'main')).toBe(base);
});
