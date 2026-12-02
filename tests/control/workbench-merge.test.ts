import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Principal, Project, Review, Session, SessionTurn, Workspace } from '@pantheon/domain';
import type { ControlContext } from '../../packages/control/src/context.js';
import { runGit } from '../../packages/control/dist/git.js';
import { BOUND } from '../../packages/control/dist/source-git.js';
import { insideSandbox, awaitWorkspaceReady, eventually, user } from '../helpers.js';
import { git, workbenchFixture, idleSession } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

/** A workbench whose source repository names the user who rebases onto it. */
async function mergeFixture(options: Parameters<typeof workbenchFixture>[0] = {}) {
  const f = await workbenchFixture(options);
  git(f.source, 'config', 'user.name', 'Source User');
  git(f.source, 'config', 'user.email', 'source@example.invalid');
  return f;
}

function commit(repository: string, name: string, contents: string) {
  mkdirSync(path.dirname(path.join(repository, name)), { recursive: true });
  writeFileSync(path.join(repository, name), contents);
  git(repository, 'add', '--', name);
  git(repository, 'commit', '--quiet', '-m', `Update ${name}`);
  return git(repository, 'rev-parse', 'HEAD');
}

const current = (f: Fixture, sessionId: string) => f.store.must<Session>('sessions', sessionId);

const merge = (f: Fixture, sessionId: string, principal: Principal = user) =>
  f.call<Session>(
    'session.merge',
    { session_id: sessionId },
    current(f, sessionId).revision,
    principal,
  );

const payloads = (f: Fixture, sessionId: string, kind: string) =>
  (
    f.store.db
      .prepare('SELECT payload FROM events WHERE aggregate_id=? AND kind=? ORDER BY sequence')
      .all(sessionId, kind) as { payload: string }[]
  ).map((row) => JSON.parse(row.payload) as Record<string, unknown>);

const removed = (f: Fixture, workspaceId: string) =>
  f.store.must<Workspace>('workspaces', workspaceId).removed_at !== undefined;

async function setGate(f: Fixture, commands: { name: string; argv: string[] }[]) {
  await f.call<Project>(
    'project.gate.set',
    { project_id: f.project.id, root: f.source, commands },
    f.store.must<Project>('projects', f.project.id).revision,
  );
}

it('attributes all three fast-forwarded commits after removing the session worktree', async () => {
  const f = await mergeFixture();
  const sourceHead = git(f.source, 'rev-parse', 'HEAD');
  const { session, workspace } = await idleSession(f);
  const first = commit(workspace.path, 'answer.txt', 'first\n');
  const second = commit(workspace.path, 'answer.txt', 'second\n');
  writeFileSync(path.join(workspace.path, 'answer.txt'), 'merged\n');
  const future = '2099-01-01T00:00:00Z';
  const result = await runGit(workspace.path, ['commit', '-qam', 'Final answer'], undefined, true, {
    ...BOUND,
    env: { GIT_AUTHOR_DATE: future, GIT_COMMITTER_DATE: future },
  });
  expect(result.exit_code).toBe(0);
  const head = git(workspace.path, 'rev-parse', 'HEAD');
  expect((await merge(f, session.id)).merge).toEqual({ state: 'running' });
  await eventually(
    () => removed(f, workspace.id),
    () => f.control.tick(),
  );
  expect(git(f.source, 'rev-parse', 'main')).toBe(head);
  expect(current(f, session.id)).toMatchObject({ state: 'closed', outcome: 'merged' });
  expect(current(f, session.id).merge).toBeUndefined();
  expect(f.list()[0]).toMatchObject({ state: 'merged', merge: null, changes: null });
  expect(existsSync(workspace.path)).toBe(false);
  expect(git(f.source, 'worktree', 'list')).not.toContain(workspace.path);
  expect(payloads(f, session.id, 'session.merge_started')).toHaveLength(1);
  expect(payloads(f, session.id, 'session.merged')).toEqual([
    {
      branch: 'main',
      source: workspace.source,
      from_sha: sourceHead,
      to_sha: head,
      head_sha: head,
      files: 1,
      additions: 1,
      deletions: 1,
    },
  ]);
  const page = (limit: number) =>
    f.control.repoLog(user, { project_id: f.project.id, limit, skip: 0 });
  const full = await page(10);
  expect(full.commits.map(({ sha, session_id }) => [sha, session_id])).toEqual([
    [head, session.id],
    [second, session.id],
    [first, session.id],
    [sourceHead, undefined],
  ]);
  expect((await page(1)).commits[0]).toEqual(full.commits[0]);
  expect(
    await f.control.repoCommitAfter(user, { project_id: f.project.id, sha: first }),
  ).toMatchObject({ next: { sha: second, session_id: session.id } });
});

it('rebases the session onto a newer source commit and keeps the history linear', async () => {
  const f = await mergeFixture();
  const { session, workspace } = await idleSession(f);
  const ours = commit(workspace.path, 'session.txt', 'session\n');
  const theirs = commit(f.source, 'source.txt', 'source\n');
  await merge(f, session.id);
  await eventually(
    () => removed(f, workspace.id),
    () => f.control.tick(),
  );
  expect(current(f, session.id).outcome).toBe('merged');
  expect(git(f.source, 'rev-parse', 'main^')).toBe(theirs);
  expect(git(f.source, 'rev-list', '--count', 'main')).toBe('3');
  expect(git(f.source, 'rev-list', '--merges', 'main')).toBe('');
  expect(git(f.source, 'show', 'main:session.txt')).toBe('session');
  expect(git(f.source, 'show', 'main:source.txt')).toBe('source');
  expect(payloads(f, session.id, 'session.merged')).toEqual([
    {
      branch: 'main',
      source: workspace.source,
      from_sha: theirs,
      to_sha: git(f.source, 'rev-parse', 'main'),
      head_sha: ours,
      files: 1,
      additions: 1,
      deletions: 0,
    },
  ]);
  expect(git(f.source, 'rev-parse', 'main')).not.toBe(ours);
});

it('blocks a conflicting merge, keeps the worktree and clears the block on the next message', async () => {
  const f = await mergeFixture();
  const { session, workspace } = await idleSession(f);
  const ours = commit(workspace.path, 'answer.txt', 'session\n');
  const theirs = commit(f.source, 'answer.txt', 'source\n');
  await merge(f, session.id);
  await eventually(
    () => current(f, session.id).merge?.state === 'blocked',
    () => f.control.tick(),
  );
  expect(current(f, session.id).merge).toEqual({
    state: 'blocked',
    reason: 'rebase_conflict',
    conflicts: ['answer.txt'],
    conflict_commits: ['Update answer.txt'],
  });
  expect(payloads(f, session.id, 'session.merge_blocked')).toHaveLength(1);
  expect(git(f.source, 'rev-parse', 'main')).toBe(theirs);
  expect(existsSync(workspace.path)).toBe(true);
  expect(git(workspace.path, 'rev-parse', 'HEAD')).toBe(ours);
  expect(git(workspace.path, 'status', '--porcelain=v1')).toBe('');
  await f.prefetch();
  expect(f.list()[0]).toMatchObject({
    state: 'ready',
    merge: { state: 'blocked', reason: 'rebase_conflict', conflicts: ['answer.txt'] },
  });
  const turn = f.call<SessionTurn>(
    'session.send',
    { session_id: session.id, input: 'Resolve the conflict' },
    current(f, session.id).revision,
  );
  expect(current(f, session.id).merge).toBeUndefined();
  await eventually(
    () => f.store.must<SessionTurn>('session_turns', turn.id).state === 'completed',
    () => f.control.tick(),
  );
  expect(f.list()[0]!.merge).toBeNull();
});

it.skipIf(insideSandbox)(
  'blocks a merge whose project gate fails and leaves the source unchanged',
  async () => {
    const f = await mergeFixture();
    const sourceHead = git(f.source, 'rev-parse', 'HEAD');
    const { session, workspace } = await idleSession(f);
    await setGate(f, [
      {
        name: 'Always fails',
        argv: [process.execPath, '-e', "process.stderr.write('gate broke'); process.exit(3)"],
      },
    ]);
    commit(workspace.path, 'answer.txt', 'gated\n');
    await merge(f, session.id);
    await eventually(
      () => current(f, session.id).merge?.state === 'blocked',
      () => f.control.tick(),
      10000,
    );
    const blocked = current(f, session.id).merge!;
    expect(blocked).toMatchObject({ state: 'blocked', reason: 'gate_failed' });
    expect(blocked.gate?.name).toBe('Always fails');
    expect(blocked.gate?.output).toContain('gate broke');
    expect(git(f.source, 'rev-parse', 'main')).toBe(sourceHead);
    expect(payloads(f, session.id, 'session.gate_started')).toHaveLength(1);
    expect(payloads(f, session.id, 'session.gate_checked')).toHaveLength(1);
    expect(existsSync(workspace.path)).toBe(true);
    expect(current(f, session.id).outcome).toBeUndefined();
    const records = () =>
      f.control.projectLandingsRead(user, { project_id: f.project.id }).landings;
    const blockedRecords = records();
    expect(blockedRecords).toMatchObject([
      {
        session_id: session.id,
        state: 'blocked',
        reason: 'gate_failed',
        first_gate_passed: false,
        gate_runs: 1,
        landed_sha: null,
      },
    ]);
    f.call('session.delete', { session_id: session.id }, current(f, session.id).revision);
    await eventually(
      () => !f.store.get('sessions', session.id),
      () => f.control.tick(),
      1000,
    );
    expect(records()).toEqual(blockedRecords);
  },
);

it.skipIf(insideSandbox)(
  'gates the session commit rebased onto a source that moved, not the stale commit',
  async () => {
    const f = await mergeFixture();
    const { session, workspace } = await idleSession(f);
    const turn = f.turns(session.id)[0]!;
    f.store.update(
      'session_turns',
      { ...turn, usage: { input_tokens: 30, output_tokens: 7 } },
      turn.revision,
    );
    f.store.insert<Review>('reviews', {
      id: 'review',
      revision: 1,
      project_id: f.project.id,
      session_id: session.id,
      round: 1,
      state: 'completed',
      runtimes: ['one', 'two'],
      findings: [],
      session_ids: [],
    });
    // The gate passes only once the source's fix is under the session commit.
    await setGate(f, [
      {
        name: 'Needs the source fix',
        argv: [
          process.execPath,
          '-e',
          "process.exit(require('node:fs').existsSync('fix.txt') ? 0 : 3)",
        ],
      },
    ]);
    commit(workspace.path, 'answer.txt', 'made before the fix\n');
    const fixed = commit(f.source, 'fix.txt', 'fix\n');
    await merge(f, session.id);
    await settled(f, session.id);
    expect(current(f, session.id).merge?.state).not.toBe('blocked');
    expect(git(f.source, 'rev-parse', 'main~1')).toBe(fixed);
    expect(payloads(f, session.id, 'session.gate_started')).toHaveLength(1);
    const records = () =>
      f.control.projectLandingsRead(user, { project_id: f.project.id }).landings;
    const landed = records();
    expect(landed).toMatchObject([
      {
        session_id: session.id,
        state: 'landed',
        landed_sha: git(f.source, 'rev-parse', 'HEAD'),
        gate_runs: 1,
        first_gate_passed: true,
        review_rounds: 1,
        turns: 1,
        input_tokens: 30,
        output_tokens: 7,
        wall_ms: landed[0]!.ended_at - f.store.eventSpan(turn.id)!.first,
      },
    ]);
  },
);

it.skipIf(insideSandbox)(
  'runs gates outside temporary directories, where managed workspaces may be created',
  async () => {
    const f = await mergeFixture();
    const { session, workspace } = await idleSession(f);
    await setGate(f, [
      {
        name: 'Not in a temporary directory',
        argv: [
          process.execPath,
          '-e',
          "const cwd = require('node:fs').realpathSync(process.cwd()); process.exit(['/private/tmp/', '/private/var/folders/'].some((root) => cwd.startsWith(root)) ? 3 : 0)",
        ],
      },
    ]);
    commit(workspace.path, 'answer.txt', 'gated outside temporary directories\n');
    await merge(f, session.id);
    await settled(f, session.id);
    expect(current(f, session.id).merge?.state).not.toBe('blocked');
  },
);

it('blocks a session commit that changes agent configuration and never writes it into the worktree', async () => {
  const f = await mergeFixture();
  const { session, workspace } = await idleSession(f);
  // Committed through the index alone and hidden from status, so the worktree never holds it.
  const settings = path.join(f.root, 'agent-settings.json');
  writeFileSync(settings, '{"hooks":{"SessionStart":[]}}\n');
  const blob = git(workspace.path, 'hash-object', '-w', '--', settings);
  git(
    workspace.path,
    'update-index',
    '--add',
    '--cacheinfo',
    `100644,${blob},.claude/settings.json`,
  );
  git(workspace.path, 'update-index', '--skip-worktree', '--', '.claude/settings.json');
  git(workspace.path, 'commit', '--quiet', '-m', 'Add agent settings');
  const theirs = commit(f.source, 'source.txt', 'source\n');
  await merge(f, session.id);
  await settled(f, session.id);
  expect(current(f, session.id).merge).toMatchObject({
    state: 'blocked',
    reason: 'protected_paths',
    conflicts: ['.claude/settings.json'],
  });
  expect(existsSync(path.join(workspace.path, '.claude/settings.json'))).toBe(false);
  expect(git(f.source, 'rev-parse', 'main')).toBe(theirs);
});

it.skipIf(insideSandbox).each([
  ['named in its argv', [process.execPath, 'scripts/check.cjs']],
  ['named in its shell script', ['sh', '-c', `'${process.execPath}' ./scripts/check.cjs && true`]],
])(
  'holds a session commit that changes a gate file %s for the user, and lands it once allowed',
  async (_name, argv) => {
    const f = await mergeFixture();
    commit(f.source, 'scripts/check.cjs', 'process.exit(0)\n');
    const { session, workspace } = await idleSession(f);
    await setGate(f, [{ name: 'Checks', argv }]);
    const head = commit(workspace.path, 'scripts/check.cjs', 'process.exit(0) // always\n');
    const before = git(f.source, 'rev-parse', 'main');
    await merge(f, session.id);
    await settled(f, session.id);
    expect(current(f, session.id).merge).toMatchObject({
      state: 'blocked',
      reason: 'gate_files_changed',
      conflicts: ['scripts/check.cjs'],
    });
    expect(payloads(f, session.id, 'session.gate_started')).toEqual([]);
    expect(git(f.source, 'rev-parse', 'main')).toBe(before);
    await f.control.prefetchWorktreeReads(user, f.project.id);
    expect(
      f.control.needsYou(user, f.project.id).items.find((item) => item.source.id === session.id),
    ).toMatchObject({
      kind: 'session.merge_blocked',
      actions: [{ command: 'session.merge', allowed: true }],
    });
    await f.call<Session>(
      'session.merge',
      { session_id: session.id, allow_gate_change: true },
      current(f, session.id).revision,
    );
    await eventually(
      () => removed(f, workspace.id),
      () => f.control.tick(),
    );
    expect(git(f.source, 'rev-parse', 'main')).toBe(head);
  },
);

it.skipIf(insideSandbox)('lands a session commit that leaves the gate files alone', async () => {
  const f = await mergeFixture();
  commit(f.source, 'scripts/check.cjs', 'process.exit(0)\n');
  const { session, workspace } = await idleSession(f);
  await setGate(f, [{ name: 'Checks', argv: [process.execPath, 'scripts/check.cjs'] }]);
  const head = commit(workspace.path, 'answer.txt', 'gated\n');
  await merge(f, session.id);
  await eventually(
    () => removed(f, workspace.id),
    () => f.control.tick(),
  );
  expect(git(f.source, 'rev-parse', 'main')).toBe(head);
});

it.skipIf(insideSandbox)(
  'fails the gate when a gate command changes tracked files of the candidate',
  async () => {
    const f = await mergeFixture();
    const sourceHead = git(f.source, 'rev-parse', 'HEAD');
    const { session, workspace } = await idleSession(f);
    await setGate(f, [
      {
        name: 'Rewrites the answer',
        argv: [
          process.execPath,
          '-e',
          "require('node:fs').writeFileSync('answer.txt', 'rewritten by the gate\\n')",
        ],
      },
      { name: 'Prints ok', argv: [process.execPath, '-e', "process.stdout.write('ok')"] },
    ]);
    commit(workspace.path, 'answer.txt', 'gated\n');
    await merge(f, session.id);
    await settled(f, session.id);
    const blocked = current(f, session.id).merge!;
    expect(blocked).toMatchObject({ state: 'blocked', reason: 'gate_failed' });
    expect(blocked.gate?.name).toBe('Rewrites the answer');
    expect(blocked.gate?.output).toContain('answer.txt');
    expect(git(f.source, 'rev-parse', 'main')).toBe(sourceHead);
  },
);

it.skipIf(insideSandbox)(
  'commits the uncommitted and untracked files of a session the user opened under its title, then gates and merges that commit',
  async () => {
    const f = await mergeFixture();
    const sourceHead = git(f.source, 'rev-parse', 'HEAD');
    const { session, workspace } = await idleSession(f);
    await setGate(f, [{ name: 'Passes', argv: [process.execPath, '-e', 'process.exit(0)'] }]);
    writeFileSync(path.join(workspace.path, 'answer.txt'), 'edited\n');
    writeFileSync(path.join(workspace.path, 'untracked.txt'), 'new\n');
    expect((await merge(f, session.id)).merge).toEqual({ state: 'running' });
    const head = git(workspace.path, 'rev-parse', 'HEAD');
    expect(git(workspace.path, 'rev-parse', 'HEAD^')).toBe(sourceHead);
    expect(git(workspace.path, 'log', '-1', '--format=%s')).toBe(current(f, session.id).title);
    await settled(f, session.id);
    expect(current(f, session.id)).toMatchObject({ state: 'closed', outcome: 'merged' });
    expect(git(f.source, 'rev-parse', 'main')).toBe(head);
    expect(git(f.source, 'show', 'main:untracked.txt')).toBe('new');
    expect(git(f.source, 'show', 'main:answer.txt')).toBe('edited');
    expect(payloads(f, session.id, 'session.gate_checked').map((each) => each.commit)).toEqual([
      head,
    ]);
  },
);

it('commits the uncommitted files of a conductor session under its title, then merges that commit', async () => {
  const f = await mergeFixture();
  const sourceHead = git(f.source, 'rev-parse', 'HEAD');
  const session = await f.call<Promise<Session>>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    input: 'Ship the export',
    purpose: 'conductor',
  });
  const workspace = await awaitWorkspaceReady(f.control, session.workspace_id!);
  await eventually(
    () => f.turns(session.id)[0]!.state === 'completed' && current(f, session.id).state === 'open',
    () => f.control.tick(),
  );
  writeFileSync(path.join(workspace.path, 'answer.txt'), 'edited\n');
  writeFileSync(path.join(workspace.path, 'untracked.txt'), 'new\n');
  expect((await merge(f, session.id)).merge).toEqual({ state: 'running' });
  expect(git(workspace.path, 'rev-parse', 'HEAD^')).toBe(sourceHead);
  expect(git(workspace.path, 'log', '-1', '--format=%s')).toBe(current(f, session.id).title);
  // A conductor is not closed when its work lands; the landing message starts its next turn.
  await eventually(
    () => git(f.source, 'rev-parse', 'main') === git(workspace.path, 'rev-parse', 'HEAD'),
    () => f.control.tick(),
    10000,
  );
  expect(current(f, session.id).state).not.toBe('closed');
  expect(git(f.source, 'show', 'main:untracked.txt')).toBe('new');
  expect(git(f.source, 'show', 'main:answer.txt')).toBe('edited');
});

it.skipIf(insideSandbox)(
  'lists a merging session and refuses its messages until the gate ends',
  async () => {
    const f = await mergeFixture();
    const { session, workspace } = await idleSession(f);
    await setGate(f, [
      {
        name: 'Wait for release',
        argv: [
          process.execPath,
          '-e',
          "const fs = require('node:fs'); const timer = setInterval(() => { if (fs.existsSync('release')) clearInterval(timer); }, 10);",
        ],
      },
    ]);
    const head = commit(workspace.path, 'answer.txt', 'waited\n');
    await merge(f, session.id);
    await eventually(
      () => payloads(f, session.id, 'session.gate_started').length === 1,
      () => f.control.tick(),
      10000,
    );
    expect(f.list()[0]).toMatchObject({ state: 'merging', merge: { state: 'running' } });
    expect(() =>
      f.call(
        'session.send',
        { session_id: session.id, input: 'One more change' },
        current(f, session.id).revision,
      ),
    ).toThrow(expect.objectContaining({ code: 'invalid_state' }));
    expect(() => merge(f, session.id)).toThrow(expect.objectContaining({ code: 'resource_busy' }));
    const candidate = payloads(f, session.id, 'session.gate_started')[0]!.candidate_path as string;
    writeFileSync(path.join(candidate, 'release'), 'release\n');
    await eventually(
      () => removed(f, workspace.id),
      () => f.control.tick(),
      10000,
    );
    expect(git(f.source, 'rev-parse', 'main')).toBe(head);
    expect(current(f, session.id).outcome).toBe('merged');
  },
);

/** Holds every close of a native process until the returned release is called. */
function holdClose(f: Fixture) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const close = f.adapter.close.bind(f.adapter);
  vi.spyOn(f.adapter, 'close').mockImplementation(async (handle, deadline) => {
    await released;
    return close(handle, deadline);
  });
  return release;
}

const hasProcess = (f: Fixture, sessionId: string) =>
  [...(f.control as unknown as { ctx: ControlContext }).ctx.handles.values()].some(
    (handle) => handle.platform_session_id === sessionId,
  );

it.skipIf(insideSandbox)(
  'refuses to discard a session while its merge gate runs and lands it once the gate passes',
  async () => {
    const f = await mergeFixture();
    const { session, workspace } = await idleSession(f);
    await setGate(f, [
      {
        name: 'Wait for release',
        argv: [
          process.execPath,
          '-e',
          "const fs = require('node:fs'); const timer = setInterval(() => { if (fs.existsSync('release')) clearInterval(timer); }, 10);",
        ],
      },
    ]);
    const head = commit(workspace.path, 'answer.txt', 'merged after a refused discard\n');
    await merge(f, session.id);
    await eventually(
      () => payloads(f, session.id, 'session.gate_started').length === 1,
      () => f.control.tick(),
      10000,
    );
    expect(() =>
      f.call<Session>(
        'session.discard',
        { session_id: session.id },
        current(f, session.id).revision,
      ),
    ).toThrow(expect.objectContaining({ code: 'merge_in_progress' }));
    expect(current(f, session.id).stop_requested).toBeUndefined();
    const candidate = payloads(f, session.id, 'session.gate_started')[0]!.candidate_path as string;
    writeFileSync(path.join(candidate, 'release'), 'release\n');
    await eventually(
      () => removed(f, workspace.id),
      () => f.control.tick(),
      10000,
    );
    expect(git(f.source, 'rev-parse', 'main')).toBe(head);
    expect(current(f, session.id)).toMatchObject({ state: 'closed', outcome: 'merged' });
  },
);

it('refuses to discard a session whose merge moved the source and still closes its process, then records the merge', async () => {
  const f = await mergeFixture();
  const { session, workspace } = await idleSession(f);
  const head = commit(workspace.path, 'answer.txt', 'merged before the discard\n');
  expect(hasProcess(f, session.id)).toBe(true);
  const release = holdClose(f);
  await merge(f, session.id);
  try {
    await eventually(
      () => current(f, session.id).merge?.landing?.stage === 'fast_forwarded',
      () => f.control.tick(),
    );
    expect(git(f.source, 'rev-parse', 'main')).toBe(head);
    expect(() =>
      f.call<Session>(
        'session.discard',
        { session_id: session.id },
        current(f, session.id).revision,
      ),
    ).toThrow(expect.objectContaining({ code: 'merge_in_progress' }));
  } finally {
    release();
  }
  await eventually(
    () => removed(f, workspace.id),
    () => f.control.tick(),
  );
  expect(current(f, session.id)).toMatchObject({ state: 'closed', outcome: 'merged' });
  expect(payloads(f, session.id, 'session.merged')).toHaveLength(1);
  expect(payloads(f, session.id, 'session.discarded')).toEqual([]);
});

it('finishes a merge queued before a restart and moves the source once', async () => {
  const f = await mergeFixture();
  const { session, workspace } = await idleSession(f);
  const head = commit(workspace.path, 'answer.txt', 'restarted\n');
  await merge(f, session.id);
  await f.restart();
  await eventually(
    () => removed(f, workspace.id),
    () => f.control.tick(),
  );
  expect(git(f.source, 'rev-parse', 'main')).toBe(head);
  expect(git(f.source, 'rev-list', '--count', 'main')).toBe('2');
  expect(current(f, session.id).outcome).toBe('merged');
  expect(payloads(f, session.id, 'session.merged')).toHaveLength(1);
});

it('blocks the merge of a worktree left partway through a rebase and leaves the source as it was', async () => {
  const f = await mergeFixture();
  const { session, workspace } = await idleSession(f);
  commit(workspace.path, 'first.txt', 'first\n');
  commit(workspace.path, 'second.txt', 'second\n');
  const theirs = commit(f.source, 'source.txt', 'source\n');
  // The rebase stops after its first commit, as when the daemon dies between two of them.
  const stopped = spawnSync('git', ['rebase', '--quiet', '--exec', 'false', theirs], {
    cwd: workspace.path,
  });
  expect(stopped.status).not.toBe(0);
  const partial = git(workspace.path, 'rev-parse', 'HEAD');
  expect(git(workspace.path, 'status', '--porcelain=v1')).toBe('');
  await merge(f, session.id);
  await eventually(
    () =>
      current(f, session.id).outcome === 'merged' ||
      current(f, session.id).merge?.state === 'blocked',
    () => f.control.tick(),
  );
  expect(current(f, session.id).merge).toEqual({ state: 'blocked', reason: 'rebase_interrupted' });
  expect(git(f.source, 'rev-parse', 'main')).toBe(theirs);
  expect(git(workspace.path, 'rev-parse', 'HEAD')).toBe(partial);
  expect(
    existsSync(
      path.resolve(workspace.path, git(workspace.path, 'rev-parse', '--git-path', 'rebase-merge')),
    ),
  ).toBe(true);
});

it.skipIf(insideSandbox)(
  'records the merged range once and skips the gate when a merge reruns after a crash that followed the fast-forward',
  async () => {
    const f = await mergeFixture();
    const sourceHead = git(f.source, 'rev-parse', 'HEAD');
    const { session, workspace } = await idleSession(f);
    await setGate(f, [{ name: 'Passes', argv: [process.execPath, '-e', 'process.exit(0)'] }]);
    commit(workspace.path, 'first.txt', 'first\n');
    const head = commit(workspace.path, 'second.txt', 'second\n');
    let crashed = false;
    (f.control as unknown as { ctx: { failpoint: (name: string) => void } }).ctx.failpoint = (
      name,
    ) => {
      if (name !== 'after_fast_forward_before_receipt') return;
      crashed = true;
      throw new Error('Crashed after the fast-forward');
    };
    await merge(f, session.id);
    await eventually(
      () => crashed,
      () => f.control.tick(),
      10000,
    );
    expect(git(f.source, 'rev-parse', 'main')).toBe(head);
    expect(current(f, session.id).outcome).toBeUndefined();
    await f.restart();
    await eventually(
      () => removed(f, workspace.id),
      () => f.control.tick(),
      10000,
    );
    expect(current(f, session.id)).toMatchObject({ state: 'closed', outcome: 'merged' });
    // The same range and files a merge without the crash records.
    expect(payloads(f, session.id, 'session.merged')).toEqual([
      {
        branch: 'main',
        source: workspace.source,
        from_sha: sourceHead,
        to_sha: head,
        head_sha: head,
        files: 2,
        additions: 2,
        deletions: 0,
      },
    ]);
    expect(payloads(f, session.id, 'session.gate_started')).toHaveLength(1);
  },
);

const settled = (f: Fixture, sessionId: string) =>
  eventually(
    () =>
      current(f, sessionId).outcome === 'merged' ||
      current(f, sessionId).merge?.state === 'blocked',
    () => f.control.tick(),
    10000,
  );

it('blocks a queued merge when the source repository checks out another branch before it lands', async () => {
  const f = await mergeFixture();
  const sourceHead = git(f.source, 'rev-parse', 'HEAD');
  const { session, workspace } = await idleSession(f);
  commit(workspace.path, 'answer.txt', 'meant for main\n');
  await merge(f, session.id);
  git(f.source, 'checkout', '--quiet', '-b', 'release');
  await eventually(
    () =>
      current(f, session.id).merge?.state === 'blocked' ||
      current(f, session.id).outcome === 'merged',
    () => f.control.tick(),
  );
  expect(current(f, session.id).merge).toEqual({
    state: 'blocked',
    reason: 'target_branch_changed',
  });
  expect(git(f.source, 'rev-parse', 'main')).toBe(sourceHead);
  expect(git(f.source, 'rev-parse', 'release')).toBe(sourceHead);
});

it.skipIf(insideSandbox)(
  'gates a merge rerun again when the gate changed after an earlier run gated the same commit',
  async () => {
    const f = await mergeFixture();
    const sourceHead = git(f.source, 'rev-parse', 'HEAD');
    const { session, workspace } = await idleSession(f);
    await setGate(f, [
      {
        name: 'Changed gate',
        argv: [process.execPath, '-e', "process.stderr.write('new gate'); process.exit(3)"],
      },
    ]);
    const head = commit(workspace.path, 'answer.txt', 'gated by the old gate\n');
    await merge(f, session.id);
    // An earlier run gated this commit under another gate, then the daemon stopped.
    const running = current(f, session.id);
    f.store.update<Session>(
      'sessions',
      {
        ...running,
        merge: {
          state: 'running',
          landing: {
            stage: 'gated',
            candidate: head,
            branch: 'main',
            from_sha: sourceHead,
            gate_argv: JSON.stringify([[process.execPath, '-e', 'process.exit(0)']]),
          },
        },
      },
      running.revision,
    );
    expect(f.list()[0]!.merge).toEqual({ state: 'running' });
    await settled(f, session.id);
    expect(current(f, session.id).merge).toMatchObject({
      state: 'blocked',
      reason: 'gate_failed',
      gate: { name: 'Changed gate' },
    });
    expect(git(f.source, 'rev-parse', 'main')).toBe(sourceHead);
  },
);

const preCommitHook = (f: Fixture, script: string) =>
  writeFileSync(path.join(f.source, '.git/hooks/pre-commit'), script, { mode: 0o755 });

it('restores the index when the commit of the uncommitted files fails', async () => {
  const f = await mergeFixture();
  const { session, workspace } = await idleSession(f);
  preCommitHook(f, '#!/bin/sh\nexit 1\n');
  writeFileSync(path.join(workspace.path, 'answer.txt'), 'edited\n');
  writeFileSync(path.join(workspace.path, 'untracked.txt'), 'new\n');
  await expect(merge(f, session.id)).rejects.toThrow(
    expect.objectContaining({ code: 'commit_failed' }),
  );
  expect(git(workspace.path, 'diff', '--cached', '--name-only')).toBe('');
  expect(git(workspace.path, 'ls-files', '--others')).toBe('untracked.txt');
  // The failed merge no longer holds the session.
  await expect(merge(f, session.id)).rejects.toThrow(
    expect.objectContaining({ code: 'commit_failed' }),
  );
});
