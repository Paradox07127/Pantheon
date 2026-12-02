import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type {
  Delivery,
  Landing,
  Principal,
  Project,
  Review,
  Session,
  Workspace,
} from '@pantheon/domain';
import { projectChanges } from '../../packages/control/dist/changes.js';
import type { ControlContext } from '../../packages/control/dist/context.js';
import * as gitModule from '../../packages/control/dist/git.js';
import * as landingRecords from '../../packages/control/dist/project-landings.js';
import { startWorkspaceProvisioning } from '../../packages/control/dist/provisioning.js';
import { BOUND } from '../../packages/control/dist/source-git.js';
import * as validation from '../../packages/control/dist/validation-executor.js';
import { awaitWorkspaceReady, eventually, insideSandbox, user } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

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

async function landReviewedBranch(f: Fixture, branch: string) {
  const started = await land(f, { branch });
  await runQueuedLandings(f, started);
  const record = f.control.projectLandingsRead(user, { project_id: f.project.id }).landings[0]!;
  expect(record).toMatchObject({ id: started.id, state: 'landed' });
  return record;
}

it.each(['succeeds', 'fails'])(
  'records branch attribution when listing the landed commits %s',
  async (listing) => {
    const f = await landFixture();
    vi.spyOn(validation, 'runValidationCommand').mockResolvedValue(passedGate());
    const tip = branch(f, 'feature', [
      ['first.txt', 'first\n'],
      ['second.txt', 'second\n'],
    ]);
    const first = git(f.source, 'rev-parse', 'feature^');
    const runGit = gitModule.runGit;
    const calls = vi.spyOn(gitModule, 'runGit');
    if (listing === 'fails')
      calls.mockImplementation((cwd, args, input, asynchronous, options) =>
        runGit(
          cwd,
          args.includes('--max-count=1000') ? ['rev-list', 'missing-ref'] : args,
          input,
          asynchronous,
          options,
        ),
      );
    const record = await landReviewedBranch(f, 'feature');
    calls.mockClear();
    const log = await f.control.repoLog(user, { project_id: f.project.id, limit: 2, skip: 0 });
    expect(log.commits.map(({ sha, landing_id }) => [sha, landing_id])).toEqual([
      [tip, record.id],
      [first, listing === 'succeeds' ? record.id : undefined],
    ]);
    expect(calls.mock.calls.filter(([, args]) => args[0] === 'rev-list')).toHaveLength(0);
  },
);

it('lands a range of 1001 commits and records the newest 1000', async () => {
  const f = await landFixture();
  vi.spyOn(validation, 'runValidationCommand').mockResolvedValue(passedGate());
  const base = git(f.source, 'rev-parse', 'main');
  const commit = [
    'commit refs/heads/feature',
    'committer Fixture <fixture@example.invalid> 1000000000 +0000',
    'data 6',
    'change',
    '',
    '',
  ].join('\n');
  const imported = await gitModule.runGit(
    f.source,
    ['fast-import', '--quiet'],
    Buffer.from(`reset refs/heads/feature\nfrom ${base}\n\n${commit.repeat(1001)}done\n`),
    true,
    BOUND,
  );
  expect(imported.exit_code).toBe(0);
  const record = await landReviewedBranch(f, 'feature');
  const page = await f.control.repoLog(user, { project_id: f.project.id, limit: 2, skip: 999 });
  expect(page.commits.map((commit) => commit.landing_id)).toEqual([record.id, undefined]);
  expect(
    f.store
      .statement('SELECT count(*) AS count FROM landing_commits WHERE landing_id=?')
      .get(record.id),
  ).toMatchObject({ count: 1000 });
});

it('counts only new review requests when a branch name is reused', async () => {
  const f = await landFixture();
  vi.spyOn(validation, 'runValidationCommand').mockResolvedValue(passedGate());
  const base = git(f.source, 'rev-parse', 'main');
  const first = branch(f, 'feature', [['first.txt', 'first']]);
  requestBranchReview(f, 'first-review', 'feature', base, first);
  expect((await landReviewedBranch(f, 'refs/heads/feature')).review_rounds).toBe(1);

  git(f.source, 'reset', '--quiet', '--hard', base);
  git(f.source, 'checkout', '--quiet', 'feature');
  const second = commit(f.source, 'second.txt', 'second');
  git(f.source, 'checkout', '--quiet', 'main');
  requestBranchReview(f, 'second-review', 'refs/heads/feature', first, second);
  expect((await landReviewedBranch(f, 'feature')).review_rounds).toBe(1);
});

it('excludes a branch review of a newer tip requested during the gate', async () => {
  const f = await landFixture();
  const queuedTip = branch(f, 'feature', [['feature.txt', 'feature']]);
  vi.spyOn(validation, 'runValidationCommand').mockImplementation(async () => {
    git(f.source, 'checkout', '--quiet', 'feature');
    const newer = commit(f.source, 'feature.txt', 'fixed');
    git(f.source, 'checkout', '--quiet', 'main');
    requestBranchReview(f, 'newer-review', 'feature', queuedTip, newer);
    return passedGate();
  });
  expect(await landReviewedBranch(f, 'feature')).toMatchObject({
    landed_sha: queuedTip,
    review_rounds: 0,
  });
});

it.each(['HEAD', 'full SHA'])(
  'counts a %s review followed by a fix and excludes a review of the base',
  async (head) => {
    const f = await landFixture();
    vi.spyOn(validation, 'runValidationCommand').mockResolvedValue(passedGate());
    const parent = git(f.source, 'rev-parse', 'main');
    const base = commit(f.source, 'base.txt', 'base');
    requestBranchReview(f, 'base-review', head === 'HEAD' ? head : base, parent, base);
    git(f.source, 'checkout', '--quiet', '-b', 'feature');
    const reviewed = commit(f.source, 'feature.txt', 'feature');
    requestBranchReview(f, 'feature-review', head === 'HEAD' ? head : reviewed, base, reviewed);
    commit(f.source, 'feature.txt', 'fixed');
    git(f.source, 'checkout', '--quiet', 'main');
    expect((await landReviewedBranch(f, 'feature')).review_rounds).toBe(1);
  },
);

it('counts a shared HEAD review only for the first queued landing of stacked branches', async () => {
  const f = await landFixture();
  vi.spyOn(validation, 'runValidationCommand').mockResolvedValue(passedGate());
  const base = git(f.source, 'rev-parse', 'main');
  const shared = branch(f, 'feature', [['feature.txt', 'feature']]);
  branch(f, 'stacked', [['stacked.txt', 'stacked']], 'feature');
  requestBranchReview(f, 'shared-review', 'HEAD', base, shared);
  const first = await land(f);
  const second = await land(f, { branch: 'stacked' });
  await runQueuedLandings(f, first, second);
  expect(f.control.projectLandingsRead(user, { project_id: f.project.id }).landings).toMatchObject([
    { id: second.id, state: 'landed', review_rounds: 0 },
    { id: first.id, state: 'landed', review_rounds: 1 },
  ]);
});

it('records workspace_failed with no review rounds when the queued source is gone', async () => {
  const f = await landFixture();
  const base = git(f.source, 'rev-parse', 'main');
  const tip = branch(f, 'feature', [['feature.txt', 'feature']]);
  requestBranchReview(f, 'feature-review', 'feature', base, tip);
  const started = await land(f);
  renameSync(f.source, path.join(f.root, 'moved-source'));
  await runQueuedLandings(f, started);
  expect(f.control.projectLandingsRead(user, { project_id: f.project.id }).landings).toMatchObject([
    { id: started.id, state: 'blocked', reason: 'workspace_failed', review_rounds: 0 },
  ]);
});

it('records unknown review rounds when rev-list cannot resolve the target branch', async () => {
  const f = await landFixture();
  branch(f, 'feature', [['feature.txt', 'feature']]);
  const started = await land(f);
  git(f.source, 'branch', '-m', 'renamed');
  await runQueuedLandings(f, started);
  expect(f.control.projectLandingsRead(user, { project_id: f.project.id }).landings).toMatchObject([
    { id: started.id, state: 'blocked', reason: 'target_branch_changed', review_rounds: null },
  ]);
});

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

it('reports no changes for a branch the target already holds', async () => {
  const f = await landFixture();
  const tip = branch(f, 'feature', [['feature.txt', 'feature\n']]);
  git(f.source, 'merge', '--quiet', '--ff-only', 'feature');
  const done = await ended(f, (await land(f)).id);
  expect(done).toMatchObject({ state: 'no_changes' });
  expect(f.control.projectLandingsRead(user, { project_id: f.project.id }).landings).toMatchObject([
    {
      id: done.id,
      state: 'no_changes',
      landed_sha: null,
      gate_runs: 0,
      first_gate_passed: null,
      wall_ms: null,
    },
  ]);
  expect(git(f.source, 'rev-parse', 'main')).toBe(tip);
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

it.skipIf(insideSandbox).each([
  ['the gate argv names', 'scripts/check.cjs', undefined],
  ['the project protects by glob', 'config/gate.json', ['config/*.json']],
])(
  'blocks a branch that changes a file %s without running the gate, and lands it when allowed',
  async (_name, file, protectedPaths) => {
    const f = await landFixture([]);
    commit(f.source, 'scripts/check.cjs', 'process.exit(0)\n');
    commit(f.source, 'config/gate.json', '{}\n');
    await f.call<Project>(
      'project.gate.set',
      {
        project_id: f.project.id,
        root: f.source,
        commands: [{ name: 'Checks', argv: [process.execPath, 'scripts/check.cjs'] }],
        ...(protectedPaths ? { protected_paths: protectedPaths } : {}),
      },
      f.store.must<Project>('projects', f.project.id).revision,
    );
    const base = git(f.source, 'rev-parse', 'main');
    const tip = branch(f, 'feature', [[file, '"changed"\n']]);
    const done = await ended(f, (await land(f)).id);
    expect(done).toMatchObject({
      state: 'blocked',
      reason: 'gate_files_changed',
      conflicts: [file],
    });
    expect(done.gate_results).toBeUndefined();
    expect(git(f.source, 'rev-parse', 'main')).toBe(base);
    const allowed = await ended(f, (await land(f, { allow_gate_change: true })).id);
    expect(allowed).toMatchObject({ state: 'landed', to_sha: tip });
    expect(git(f.source, 'rev-parse', 'main')).toBe(tip);
  },
);

it.each([
  ['passes fewer tests', { passed: 9, failed: 0, skipped: 0 }, 'passed 10→9, skipped 0→0'],
  ['skips more tests', { passed: 10, failed: 0, skipped: 1 }, 'passed 10→10, skipped 0→1'],
])(
  'holds a branch whose gate %s than the last landing on the target, and lands it when allowed',
  async (_name, tests, counts) => {
    const f = await landFixture();
    const runs = [{ passed: 10, failed: 0, skipped: 0 }, tests, tests];
    vi.spyOn(validation, 'runValidationCommand').mockImplementation(async () => ({
      ...passedGate(),
      tests: runs.shift(),
    }));
    branch(f, 'feature', [['feature.txt', 'feature\n']]);
    expect(await ended(f, (await land(f)).id)).toMatchObject({ state: 'landed' });
    const landed = git(f.source, 'rev-parse', 'main');
    const tip = branch(f, 'second', [['second.txt', 'second\n']]);
    const done = await ended(f, (await land(f, { branch: 'second' })).id);
    expect(done).toMatchObject({ state: 'blocked', reason: `tests_dropped: Passes: ${counts}` });
    expect(git(f.source, 'rev-parse', 'main')).toBe(landed);
    const allowed = await ended(
      f,
      (await land(f, { branch: 'second', allow_gate_change: true })).id,
    );
    expect(allowed).toMatchObject({ state: 'landed', to_sha: tip });
    expect(git(f.source, 'rev-parse', 'main')).toBe(tip);
  },
);

it('blocks a landing whose root checked out another branch after the request', async () => {
  const f = await landFixture();
  const base = git(f.source, 'rev-parse', 'main');
  const tip = branch(f, 'feature', [['feature.txt', 'feature\n']]);
  const started = await land(f);
  git(f.source, 'checkout', '--quiet', '-b', 'elsewhere');
  const done = await ended(f, started.id);
  expect(done).toMatchObject({ state: 'blocked', reason: 'target_branch_changed' });
  expect(git(f.source, 'rev-parse', 'main')).toBe(base);
  expect(git(f.source, 'rev-parse', 'elsewhere')).toBe(base);
  expect(git(f.source, 'rev-parse', 'feature')).toBe(tip);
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
  'reports no changes for a branch whose commits already landed as one commit',
  async () => {
    const f = await landFixture();
    branch(f, 'feature', [
      ['feature.txt', 'feature\n'],
      ['second.txt', 'second\n'],
    ]);
    await ended(f, (await land(f, { message: 'Land the feature' })).id);
    const landed = git(f.source, 'rev-parse', 'main');
    expect(await ended(f, (await land(f)).id)).toMatchObject({ state: 'no_changes' });
    expect(git(f.source, 'rev-parse', 'main')).toBe(landed);
  },
);

it.skipIf(insideSandbox).each([
  ['its own commits', undefined, 'Update stacked.txt'],
  ['its own commits as one commit', 'Land the second branch', 'Land the second branch'],
])(
  'lands %s and counts only its own reviews, for a branch cut from a branch that landed as one commit',
  async (_name, message, subject) => {
    const f = await landFixture();
    const base = git(f.source, 'rev-parse', 'main');
    const parent = branch(f, 'feature', [
      ['stacked.txt', 'first\n'],
      ['stacked.txt', 'second\n'],
    ]);
    const tip = branch(f, 'second', [['stacked.txt', 'third\n']], 'feature');
    requestBranchReview(f, 'parent-review', 'feature', base, parent);
    requestBranchReview(f, 'child-review', 'second', parent, tip);
    const first = await land(f, { message: 'Land the feature' });
    await runQueuedLandings(f, first);
    const squashed = git(f.source, 'rev-parse', 'main');
    const second = await land(f, { branch: 'second', message });
    await runQueuedLandings(f, second);
    expect(row(f, second.id)).toMatchObject({ state: 'landed', from_sha: squashed });
    expect(
      f.control.projectLandingsRead(user, { project_id: f.project.id }).landings,
    ).toMatchObject([
      { id: second.id, state: 'landed', review_rounds: 1 },
      { id: first.id, state: 'landed', review_rounds: 1 },
    ]);
    expect(git(f.source, 'rev-parse', 'main~1')).toBe(squashed);
    expect(git(f.source, 'log', '-1', '--format=%B', 'main')).toBe(subject);
    expect(git(f.source, 'show', 'main:stacked.txt')).toBe('third');
    expect(git(f.source, 'rev-parse', 'second')).toBe(tip);
  },
);

it.skipIf(insideSandbox)(
  'lands when an earlier squashed landing names a commit git no longer has',
  async () => {
    const f = await landFixture();
    branch(f, 'feature', [['stacked.txt', 'first\n']]);
    branch(f, 'second', [['stacked.txt', 'second\n']], 'feature');
    const first = await ended(f, (await land(f, { message: 'Land the feature' })).id);
    const earlier = row(f, first.id);
    f.store.update<Landing>(
      'landings',
      { ...earlier, to_sha: '0123456789012345678901234567890123456789' },
      earlier.revision,
    );
    const done = await ended(f, (await land(f, { branch: 'second' })).id);
    expect(done).toMatchObject({ state: 'landed' });
  },
);

it.skipIf(insideSandbox)(
  'blocks with the git error when git cannot tell whether the target holds an earlier squashed landing',
  async () => {
    const f = await landFixture();
    branch(f, 'feature', [['stacked.txt', 'first\n']]);
    branch(f, 'second', [['stacked.txt', 'second\n']], 'feature');
    await ended(f, (await land(f, { message: 'Land the feature' })).id);
    const squashed = git(f.source, 'rev-parse', 'main');
    const runGit = gitModule.runGit;
    const squashedCheck = (args: string[], options?: { env?: NodeJS.ProcessEnv }) =>
      args[1] === '--is-ancestor' && args[3] === 'refs/heads/main' && options?.env === undefined;
    vi.spyOn(gitModule, 'runGit').mockImplementation((cwd, args, input, asynchronous, options) =>
      runGit(
        cwd,
        squashedCheck(args, options) ? [...args.slice(0, 2), 'missing-ref', args[3]!] : args,
        input,
        asynchronous,
        options,
      ),
    );
    const done = await ended(f, (await land(f, { branch: 'second' })).id);
    expect(done).toMatchObject({
      state: 'blocked',
      reason: expect.stringMatching(/^landing_failed: .*missing-ref/),
    });
    expect(git(f.source, 'rev-parse', 'main')).toBe(squashed);
  },
);

it.skipIf(insideSandbox)(
  'rebases only its own commit, for a branch cut from a branch that landed with its commits',
  async () => {
    const f = await landFixture();
    const kept = branch(f, 'feature', [
      ['stacked.txt', 'first\n'],
      ['stacked.txt', 'second\n'],
    ]);
    branch(f, 'second', [['stacked.txt', 'third\n']], 'feature');
    expect(await ended(f, (await land(f)).id)).toMatchObject({ state: 'landed', to_sha: kept });
    const moved = commit(f.source, 'other.txt', 'other\n');
    const done = await ended(f, (await land(f, { branch: 'second' })).id);
    expect(done).toMatchObject({ state: 'landed', from_sha: moved });
    expect(git(f.source, 'rev-list', '--count', `${moved}..main`)).toBe('1');
    expect(git(f.source, 'show', 'main:stacked.txt')).toBe('third');
  },
);

it.skipIf(insideSandbox)(
  'rebases a branch cut from the target as before, after another branch landed as one commit',
  async () => {
    const f = await landFixture();
    branch(f, 'feature', [
      ['stacked.txt', 'first\n'],
      ['stacked.txt', 'second\n'],
    ]);
    branch(f, 'other', [['other.txt', 'other\n']]);
    await ended(f, (await land(f, { message: 'Land the feature' })).id);
    const squashed = git(f.source, 'rev-parse', 'main');
    const done = await ended(f, (await land(f, { branch: 'other' })).id);
    expect(done).toMatchObject({ state: 'landed', from_sha: squashed });
    expect(git(f.source, 'rev-parse', 'main~1')).toBe(squashed);
    expect(git(f.source, 'show', 'main:stacked.txt')).toBe('second');
    expect(git(f.source, 'show', 'main:other.txt')).toBe('other');
  },
);

it.skipIf(insideSandbox)(
  'lands only its own commit, for a branch cut before the branch it came from got more commits and landed as one commit',
  async () => {
    const f = await landFixture();
    branch(f, 'feature', [
      ['stacked.txt', 'first\n'],
      ['stacked.txt', 'second\n'],
    ]);
    branch(f, 'second', [['own.txt', 'own\n']], 'feature~1');
    expect(await ended(f, (await land(f, { message: 'Land the feature' })).id)).toMatchObject({
      state: 'landed',
    });
    const squashed = git(f.source, 'rev-parse', 'main');
    const done = await ended(f, (await land(f, { branch: 'second' })).id);
    expect(done).toMatchObject({ state: 'landed', from_sha: squashed });
    expect(git(f.source, 'rev-list', '--count', `${squashed}..main`)).toBe('1');
    expect(git(f.source, 'show', 'main:stacked.txt')).toBe('second');
    expect(git(f.source, 'show', 'main:own.txt')).toBe('own');
  },
);

it.skipIf(insideSandbox)(
  'rebases from the nearest commit that landed as one commit, for a branch cut from a chain of such branches',
  async () => {
    const f = await landFixture();
    branch(f, 'feature', [['stacked.txt', 'first\n']]);
    branch(f, 'second', [['added.txt', 'second\n']], 'feature');
    branch(f, 'third', [['own.txt', 'own\n']], 'second');
    git(f.source, 'checkout', '--quiet', 'feature');
    commit(f.source, 'later.txt', 'later\n');
    git(f.source, 'checkout', '--quiet', 'main');
    expect(
      await ended(f, (await land(f, { branch: 'second', message: 'Land the second' })).id),
    ).toMatchObject({ state: 'landed' });
    expect(await ended(f, (await land(f, { message: 'Land the feature' })).id)).toMatchObject({
      state: 'landed',
    });
    const moved = commit(f.source, 'added.txt', 'moved\n');
    const done = await ended(f, (await land(f, { branch: 'third' })).id);
    expect(done).toMatchObject({ state: 'landed', from_sha: moved });
    expect(git(f.source, 'rev-list', '--count', `${moved}..main`)).toBe('1');
    expect(git(f.source, 'show', 'main:own.txt')).toBe('own');
    expect(git(f.source, 'show', 'main:added.txt')).toBe('moved');
    expect(git(f.source, 'show', 'main:later.txt')).toBe('later');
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

it.skipIf(insideSandbox).each<[string, string, string, Partial<Landing>]>([
  ['lands without leave a branch that', 'own.txt', 'own\n', { state: 'landed' }],
  [
    'blocks a branch that changes the gate file back and',
    'scripts/check.cjs',
    'process.exit(0)\n',
    { state: 'blocked', reason: 'gate_files_changed', conflicts: ['scripts/check.cjs'] },
  ],
])(
  '%s was cut from a branch whose gate file change landed as one commit with leave',
  async (_name, file, contents, expected) => {
    const f = await landFixture([]);
    commit(f.source, 'scripts/check.cjs', 'process.exit(0)\n');
    await setGate(f, [{ name: 'Checks', argv: [process.execPath, 'scripts/check.cjs'] }]);
    branch(f, 'feature', [['scripts/check.cjs', '"changed"\n']]);
    branch(f, 'second', [[file, contents]], 'feature');
    expect(
      await ended(f, (await land(f, { message: 'Land the feature', allow_gate_change: true })).id),
    ).toMatchObject({ state: 'landed' });
    const squashed = git(f.source, 'rev-parse', 'main');
    const done = await ended(f, (await land(f, { branch: 'second' })).id);
    expect(done).toMatchObject(expected);
    if (expected.state === 'blocked') expect(git(f.source, 'rev-parse', 'main')).toBe(squashed);
    else expect(git(f.source, 'show', `main:${file}`)).toBe(contents.trim());
  },
);

it('reports no changes for a branch with a message whose commits undo each other', async () => {
  const f = await landFixture();
  const base = git(f.source, 'rev-parse', 'main');
  branch(f, 'feature', [['feature.txt', 'feature\n']]);
  git(f.source, 'checkout', '--quiet', 'feature');
  git(f.source, 'revert', '--no-edit', 'HEAD');
  git(f.source, 'checkout', '--quiet', 'main');
  const done = await ended(f, (await land(f, { message: 'Land the feature' })).id);
  expect(done).toMatchObject({ state: 'no_changes' });
  expect(git(f.source, 'rev-parse', 'main')).toBe(base);
});

it('blocks a queued landing whose root lost its gate commands before it ran', async () => {
  const f = await landFixture();
  const base = git(f.source, 'rev-parse', 'main');
  branch(f, 'feature', [['feature.txt', 'feature\n']]);
  const started = await land(f);
  await setGate(f, []);
  const done = await ended(f, started.id);
  expect(done).toMatchObject({ state: 'blocked', reason: 'no_gate_commands' });
  expect(git(f.source, 'rev-parse', 'main')).toBe(base);
});

const writer: Principal = { id: 'some-writer', role: 'writer' };

it.each<[string, (f: Fixture) => Promise<unknown>, string]>([
  [
    'a root that is not a project root',
    (f) => land(f, { root: path.dirname(f.source) }),
    'not_found',
  ],
  ['a branch that does not exist', (f) => land(f, { branch: 'no-such-branch' }), 'invalid_input'],
  [
    'a branch that looks like an option',
    (f) => land(f, { branch: `--output=${path.join(f.root, 'leaked')}` }),
    'invalid_input',
  ],
  [
    'a root without gate commands',
    async (f) => {
      await setGate(f, []);
      return land(f);
    },
    'no_gate_commands',
  ],
  [
    'a root with a detached HEAD',
    (f) => {
      git(f.source, 'checkout', '--quiet', '--detach', 'main');
      return land(f);
    },
    'invalid_state',
  ],
  ['a principal other than the user', (f) => land(f, {}, writer), 'permission_denied'],
  [
    'a branch already landing',
    async (f) => {
      await land(f);
      return land(f);
    },
    'resource_busy',
  ],
])('refuses %s and queues no other landing', async (_name, run, code) => {
  const f = await landFixture();
  branch(f, 'feature', [['feature.txt', 'feature\n']]);
  const error = await run(f).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toMatchObject({ code });
  if (code === 'no_gate_commands')
    expect(error).toMatchObject({ details: { project_id: f.project.id } });
  expect(f.store.list<Landing>('landings')).toHaveLength(code === 'resource_busy' ? 1 : 0);
  expect(f.store.list<Workspace>('workspaces')).toHaveLength(code === 'resource_busy' ? 1 : 0);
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

it('counts a passing retry as a flip only when the first attempt failed on code', async () => {
  const f = await landFixture([
    { name: 'Setup', argv: ['setup'] },
    { name: 'Build', argv: ['build'] },
  ]);
  vi.spyOn(f.store, 'now').mockReturnValue(Date.UTC(2026, 3, 1));
  f.call('workflow.policy.set', { project_id: f.project.id, gate_on_fail: 'retry' });
  const check = vi
    .spyOn(validation, 'runValidationCommand')
    .mockResolvedValueOnce({ ...passedGate(), exit_code: null, timedOut: true })
    .mockResolvedValueOnce(passedGate())
    .mockResolvedValueOnce({ ...passedGate(), exit_code: 1, tail: 'build failed' })
    .mockResolvedValueOnce(passedGate());
  branch(f, 'feature', [['feature.txt', 'feature']]);
  const started = await land(f);
  await runQueuedLandings(f, started);
  expect(row(f, started.id).state).toBe('landed');
  expect(check).toHaveBeenCalledTimes(4);
  expect(f.control.projectSignals(user, f.project.id).issues).toMatchObject([
    { source: 'gate_flaky', title: 'Build', count: 1 },
  ]);
});

it('counts retries of one branch as one source and opens on a second branch', async () => {
  const f = await landFixture();
  vi.spyOn(f.store, 'now').mockReturnValue(Date.UTC(2026, 3, 1));
  const check = vi.spyOn(validation, 'runValidationCommand').mockResolvedValue({
    ...passedGate(),
    exit_code: 1,
    tail: 'build failed',
  });
  branch(f, 'feature', [['feature.txt', 'feature']]);
  git(f.source, 'branch', 'review', 'feature');
  for (const name of ['feature', 'refs/heads/feature', 'review']) {
    const landing = await land(f, { branch: name });
    await runQueuedLandings(f, landing);
    expect(row(f, landing.id).reason).toBe('gate_failed');
    expect(f.store.kindEvents(f.project.id, ['signal.opened'])).toHaveLength(
      name === 'review' ? 1 : 0,
    );
  }
  check.mockResolvedValue(passedGate());
  await runQueuedLandings(f, await land(f));
  expect(f.control.projectSignals(user, f.project.id).issues).toMatchObject([
    { source: 'gate_flaky', count: 1, state: 'open' },
    { source: 'gate_repeat', count: 3, state: 'resolved' },
  ]);
});

it('starts the gate of a branch landing only after a session merge of the same root ends', async () => {
  const f = await landFixture();
  const session = await f.create();
  const workspace = await awaitWorkspaceReady(f.control, session.workspace_id!);
  await eventually(
    () =>
      f.turns(session.id)[0]!.state === 'completed' &&
      f.store.must<Session>('sessions', session.id).state === 'open',
    () => f.control.tick(),
  );
  commit(workspace.path, 'answer.txt', 'merged by the session\n');
  branch(f, 'feature', [['feature.txt', 'feature\n']]);
  const order: string[] = [];
  vi.spyOn(validation, 'runValidationCommand').mockImplementation(async (input) => {
    const owner = input.key.split(':')[1]!.split('-')[0]!;
    order.push(`${owner} started`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    order.push(`${owner} ended`);
    return passedGate();
  });
  await f.call(
    'session.merge',
    { session_id: session.id },
    f.store.must<Session>('sessions', session.id).revision,
  );
  await eventually(
    () => order.length > 0,
    () => f.control.tick(),
    10000,
  );
  const done = await ended(f, (await land(f)).id);
  expect(done.state).toBe('landed');
  expect(order).toEqual(['session started', 'session ended', 'land started', 'land ended']);
  expect(git(f.source, 'show', 'main:answer.txt')).toBe('merged by the session');
  expect(git(f.source, 'show', 'main:feature.txt')).toBe('feature');
});

it.skipIf(insideSandbox)(
  'reruns a branch landing gate from the start after shutdown interrupts its command',
  async () => {
    const f = await landFixture([]);
    const runs = path.join(f.root, 'gate-runs');
    const started = path.join(f.root, 'checking');
    await setGate(f, [
      { name: 'Prepare', argv: ['sh', '-c', 'echo prepare >> "$1"', 'sh', runs] },
      {
        name: 'Check',
        argv: [
          'sh',
          '-c',
          'echo check >> "$1"; if [ ! -e "$2" ]; then touch "$2"; exec tail -f /dev/null; fi',
          'sh',
          runs,
          started,
        ],
      },
    ]);
    const tip = branch(f, 'feature', [['feature.txt', 'feature\n']]);
    const { id } = await land(f);
    await eventually(
      () => existsSync(started),
      () => f.control.tick(),
    );
    await f.control.shutdown();
    expect(row(f, id)).toMatchObject({
      state: 'running',
      gate_results: [{ name: 'Prepare', state: 'passed' }],
    });
    await f.restart(undefined, { abandon: true });
    expect(await ended(f, id)).toMatchObject({
      state: 'landed',
      to_sha: tip,
      gate_results: [
        { name: 'Prepare', state: 'passed' },
        { name: 'Check', state: 'passed' },
      ],
    });
    expect(
      f.control.projectLandingsRead(user, { project_id: f.project.id }).landings,
    ).toMatchObject([
      { id, state: 'landed', landed_sha: tip, gate_runs: 2, first_gate_passed: false },
    ]);
    expect(readFileSync(runs, 'utf8')).toBe('prepare\ncheck\nprepare\ncheck\n');
    expect(git(f.source, 'rev-parse', 'main')).toBe(tip);
  },
);

it('leaves the commits of a landing that waited for the root unsquashed when the daemon stops', async () => {
  const f = await landFixture();
  branch(f, 'feature', [['feature.txt', 'feature\n']]);
  branch(f, 'other', [
    ['other.txt', 'other\n'],
    ['more.txt', 'more\n'],
  ]);
  let release: () => void = () => {};
  const gate = vi.spyOn(validation, 'runValidationCommand').mockImplementation(async () => {
    await new Promise<void>((resolve) => (release = resolve));
    return passedGate();
  });
  const first = await land(f);
  await eventually(
    () => gate.mock.calls.length === 1,
    () => f.control.tick(),
    10000,
  );
  const waiting = await land(f, { branch: 'other', message: 'Land the other branch' });
  await eventually(
    () => row(f, waiting.id).state === 'running',
    () => f.control.tick(),
    10000,
  );
  expect(gate.mock.calls[0]![0].key).toContain(first.id);
  const stopping = f.control.shutdown();
  release();
  await stopping;
  const worktree = f.store.must<Workspace>('workspaces', row(f, waiting.id).workspace_id).path;
  expect(git(worktree, 'rev-list', '--count', `${git(f.source, 'rev-parse', 'main')}..HEAD`)).toBe(
    '2',
  );
  expect(gate).toHaveBeenCalledTimes(1);
});

const cancel = (f: Fixture, landingId: string) =>
  f.call<Landing>('project.landing.cancel', { landing_id: landingId });

it('ends a landing cancelled before it runs as cancelled, without its gate, and lands the branch again', async () => {
  const f = await landFixture();
  const base = git(f.source, 'rev-parse', 'main');
  branch(f, 'feature', [['feature.txt', 'feature\n']]);
  const gate = vi.spyOn(validation, 'runValidationCommand');
  const started = await land(f);
  expect(cancel(f, started.id)).toMatchObject({ state: 'queued', cancel_requested: true });
  const done = await ended(f, started.id);
  expect(done).toMatchObject({ state: 'blocked', reason: 'cancelled' });
  expect(gate).not.toHaveBeenCalled();
  expect(removalsQueued(f)).toContain(done.workspace_id);
  expect(git(f.source, 'rev-parse', 'main')).toBe(base);
  expect(await land(f)).toMatchObject({ state: 'queued', branch: 'feature' });
});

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

it('requires the reviewed head, confirmation commits and explicit delivery identity at landing admission', async () => {
  const f = await landFixture();
  const { input, delivery, review, head, target } = await linkedDelivery(f);
  await expect(land(f, { ...input, expected_head: target })).rejects.toHaveProperty(
    'code',
    'revision_conflict',
  );
  f.store.update<Review>('reviews', { ...review, delivery_id: 'another-work' }, review.revision);
  await expect(land(f, input)).rejects.toThrow('passing verdict');
  await expect(async () =>
    f.call('review.range', {
      root: f.source,
      base: 'refs/heads/main',
      head: 'refs/heads/feature',
      delivery_id: delivery.id,
      expected_range: { from_sha: target, to_sha: head },
      paths: ['feature.txt'],
    }),
  ).rejects.toThrow('covers the whole diff');
  expect(f.store.list('landings')).toEqual([]);
});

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

it('ends at once a landing cancelled while another landing holds the root, and lands the branch again', async () => {
  const f = await landFixture();
  branch(f, 'feature', [['feature.txt', 'feature\n']]);
  branch(f, 'other', [['other.txt', 'other\n']]);
  let release: () => void = () => {};
  const gate = vi
    .spyOn(validation, 'runValidationCommand')
    .mockResolvedValue(passedGate())
    .mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => (release = resolve));
      return passedGate();
    });
  const first = await land(f);
  await eventually(
    () => gate.mock.calls.length === 1,
    () => f.control.tick(),
    10000,
  );
  const waiting = await land(f, { branch: 'other' });
  await eventually(
    () => row(f, waiting.id).state === 'running',
    () => f.control.tick(),
    10000,
  );
  cancel(f, waiting.id);
  await eventually(
    () => row(f, waiting.id).state === 'blocked',
    () => f.control.tick(),
    10000,
  );
  expect(row(f, waiting.id)).toMatchObject({ reason: 'cancelled' });
  expect(row(f, first.id).state).toBe('running');
  const again = await land(f, { branch: 'other' });
  expect(again).toMatchObject({ state: 'queued', branch: 'other' });
  release();
  expect(await ended(f, first.id)).toMatchObject({ state: 'landed' });
  expect(await ended(f, again.id)).toMatchObject({ state: 'landed' });
});

it('refuses to cancel a landing that passed its gate', async () => {
  const f = await landFixture();
  branch(f, 'feature', [['feature.txt', 'feature\n']]);
  const started = await land(f);
  const current = row(f, started.id);
  f.store.update<Landing>(
    'landings',
    {
      ...current,
      state: 'running',
      landing: { stage: 'gated', candidate: 'c', branch: 'main', from_sha: 'f' },
    },
    current.revision,
  );
  expect(() => cancel(f, started.id)).toThrow(expect.objectContaining({ code: 'invalid_state' }));
  expect(row(f, started.id).cancel_requested).toBeUndefined();
});

it('refuses to cancel a landing that already landed', async () => {
  const f = await landFixture();
  branch(f, 'feature', [['feature.txt', 'feature\n']]);
  const done = await ended(f, (await land(f)).id);
  expect(done.state).toBe('landed');
  expect(() => cancel(f, done.id)).toThrow(expect.objectContaining({ code: 'invalid_state' }));
  expect(row(f, done.id).cancel_requested).toBeUndefined();
});

it('lists a finished landing in the change list for one day, and a queued one until it ends', async () => {
  const f = await landFixture();
  const now = f.store.now(),
    hour = 60 * 60_000;
  const insert = (name: string, state: Landing['state'], finished?: number) =>
    f.store.insert<Landing>('landings', {
      id: `landing-${name}`,
      revision: 1,
      project_id: f.project.id,
      root: f.source,
      branch: name,
      target_branch: 'main',
      workspace_id: `workspace-${name}`,
      state,
      ...(finished === undefined ? {} : { reason: 'gate_failed', finished_at: finished }),
    });
  insert('old', 'blocked', now - 25 * hour);
  insert('recent', 'blocked', now - hour);
  insert('waiting', 'queued');
  const ctx = (f.control as unknown as { ctx: ControlContext }).ctx;
  const rows = projectChanges(ctx, user, f.project.id, []).filter((each) => each.kind === 'branch');
  expect(rows.map((each) => each.id).sort()).toEqual([
    'landing:landing-recent',
    'landing:landing-waiting',
  ]);
});
