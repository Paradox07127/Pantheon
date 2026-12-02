import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  credentialRole,
  type Project,
  type Review,
  type Session,
  type SessionSpec,
  type Workspace,
} from '@pantheon/domain';
import { command } from '@pantheon/protocol';
import { reviewerDirectory, sessionChanges } from '../../packages/control/dist/review.js';
import * as validation from '../../packages/control/dist/validation-executor.js';
import { eventually, user } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

const passed = (): validation.ValidationResult => ({
  exit_code: 0,
  timedOut: false,
  signal: null,
  duration_ms: 1,
  stdout: Buffer.alloc(0),
  stderr: Buffer.alloc(0),
  log: Buffer.alloc(0),
  tail: '',
  stdout_sha256: '',
  stderr_sha256: '',
  output_truncated: false,
});

/** A turn input the fixture runtime runs as these steps. */
const script = (...steps: object[]) => `fixture-script\n${JSON.stringify(steps)}`;
const writeAndCommit = script(
  { write: { path: 'notes.txt', text: 'notes\n' } },
  { commit: 'Add notes' },
);

const refusal = async (run: () => unknown) => {
  try {
    await run();
  } catch (error) {
    return error as { code: string; message: string };
  }
  throw new Error('Expected a refusal');
};

const current = (f: Fixture, id: string) => f.store.must<Session>('sessions', id);
const head = (f: Fixture) => git(f.source, 'rev-parse', 'HEAD').trim();

async function folderSession(f: Fixture, input = writeAndCommit, workspace = 'auto') {
  const session = await f.call<Promise<Session>>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    input,
    workspace,
  });
  await eventually(
    () => f.turns(session.id).every((turn) => !['queued', 'running'].includes(turn.state)),
    () => f.control.tick(),
  );
  return current(f, session.id);
}

async function withGate(f: Fixture) {
  vi.spyOn(validation, 'runValidationCommand').mockResolvedValue(passed());
  await f.call(
    'project.gate.set',
    { project_id: f.project.id, root: f.source, commands: [{ name: 'check', argv: ['check'] }] },
    f.store.must<Project>('projects', f.project.id).revision,
  );
}

async function runGates(f: Fixture, id: string) {
  await f.call('session.gates.run', { session_id: id }, current(f, id).revision);
  await eventually(
    () => !f.control.sessionGates(user, id).running,
    () => f.control.tick(),
  );
}

const land = (f: Fixture, id: string) =>
  f.call<Promise<Session>>('session.merge', { session_id: id }, current(f, id).revision);

it('records the folder HEAD a new folder session opens on and keeps its commit in the diff', async () => {
  const f = await workbenchFixture();
  const before = head(f);
  const session = await folderSession(f);
  const workspace = f.store.must<Workspace>('workspaces', session.workspace_id!);
  expect(workspace).toMatchObject({ kind: 'in_place', path: realpathSync(f.source) });
  expect(session.in_place).toEqual({ base_sha: before });
  expect(head(f)).not.toBe(before);
  const diff = await f.control.sessionDiff(user, session.id);
  expect(diff.base_sha).toBe(before);
  expect(diff.files.map((file) => file.path)).toEqual(['notes.txt']);
  await f.prefetch();
  expect(f.list().find((row) => row.id === session.id)).toMatchObject({
    lands: true,
    holds_folder: true,
    state: 'ready',
    changes: { files: 1 },
  });
});

it('runs a new folder session the user opened without Pantheon tools, text or memory', async () => {
  const f = await workbenchFixture();
  Object.assign(f.adapter, { questionTool: 'ask_human' });
  Object.assign(f.control['ctx'], {
    issueSessionCredential: () => ({
      token_file: path.join(f.root, 'token'),
      daemon_url: 'http://127.0.0.1:1',
    }),
  });
  const draft = f.call<{ id: string; revision: number }>('memory.propose', {
    project_id: f.project.id,
    key: 'language',
    kind: 'decision',
    text: 'Use precise terminology',
  });
  f.call('memory.commit', { memory_id: draft.id }, draft.revision);
  const send = vi.spyOn(f.adapter, 'send');
  const session = await folderSession(f, 'Look around');
  const spec = f.start.mock.calls.at(-1)![0] as SessionSpec;
  expect(spec.pantheon_mcp).toBeUndefined();
  expect(spec.control_instructions ?? '').toBe('');
  expect(send.mock.calls[0]![1].input).not.toContain('[Pantheon current project memory]');
});

it('runs the gates of a new folder session and lands it on the current branch once they pass', async () => {
  const f = await workbenchFixture();
  await withGate(f);
  const session = await folderSession(f);
  const first = head(f);
  writeFileSync(path.join(f.source, 'notes.txt'), 'notes\nmore notes\n');
  git(f.source, 'commit', '-qam', 'Extend notes');
  expect(f.list().find((row) => row.id === session.id)?.gate).toBeUndefined();
  expect((await refusal(() => land(f, session.id))).code).toBe('gate_required');
  await runGates(f, session.id);
  expect(f.control.sessionGates(user, session.id).last?.commit).toBe(head(f));
  const preflight = await f.control.sessionPreflight(user, session.id);
  expect(preflight).toMatchObject({
    target_branch: 'main',
    commit_count: 1,
    files_changed: 1,
    gate: { last: 'passed' },
    can_merge: true,
  });
  const landed = head(f);
  await land(f, session.id);
  expect(current(f, session.id)).toMatchObject({ outcome: 'merged', state: 'closed' });
  expect(head(f)).toBe(landed);
  const file = { project_id: f.project.id, path: 'notes.txt' };
  const firstCommit = { sha: first, session_id: session.id };
  const tip = { sha: landed };
  expect((await f.control.repoFileHistory(user, file)).changes[0]).not.toHaveProperty('session_id');
  expect((await f.control.repoBlame(user, file)).chunks).toMatchObject([firstCommit, tip]);
  expect((await f.control.repoFileHistory(user, file)).changes).toMatchObject([tip, firstCommit]);
  expect(git(f.source, 'branch', '--show-current').trim()).toBe('main');
});

it('holds a folder session that changed a gate file for the user, and lands it once allowed', async () => {
  const f = await workbenchFixture();
  mkdirSync(path.join(f.source, 'scripts'));
  writeFileSync(path.join(f.source, 'scripts/check.cjs'), 'process.exit(1)\n');
  git(f.source, 'add', 'scripts/check.cjs');
  git(f.source, 'commit', '--quiet', '-m', 'Add the check');
  vi.spyOn(validation, 'runValidationCommand').mockResolvedValue(passed());
  await f.call(
    'project.gate.set',
    {
      project_id: f.project.id,
      root: f.source,
      commands: [{ name: 'check', argv: ['node', 'scripts/check.cjs'] }],
    },
    f.store.must<Project>('projects', f.project.id).revision,
  );
  const session = await folderSession(
    f,
    script(
      { write: { path: 'scripts/check.cjs', text: 'process.exit(0)\n' } },
      { commit: 'Pass the check' },
    ),
  );
  await runGates(f, session.id);
  await land(f, session.id);
  expect(current(f, session.id)).toMatchObject({
    state: 'open',
    merge: { state: 'blocked', reason: 'gate_files_changed', conflicts: ['scripts/check.cjs'] },
  });
  await f.call<Session>(
    'session.merge',
    { session_id: session.id, allow_gate_change: true },
    current(f, session.id).revision,
  );
  expect(current(f, session.id)).toMatchObject({ outcome: 'merged', state: 'closed' });
  expect(f.control.projectLandingsRead(user, { project_id: f.project.id }).landings).toMatchObject([
    {
      session_id: session.id,
      state: 'landed',
      landed_sha: head(f),
      gate_runs: 0,
      first_gate_passed: null,
    },
    {
      session_id: session.id,
      state: 'blocked',
      reason: 'gate_files_changed',
      landed_sha: null,
      gate_runs: 1,
      first_gate_passed: true,
    },
  ]);
});

it.each([
  ['passes fewer tests', { passed: 9, failed: 0, skipped: 0 }, 'passed 10→9, skipped 0→0'],
  ['skips more tests', { passed: 10, failed: 0, skipped: 1 }, 'passed 10→10, skipped 0→1'],
])(
  'holds a folder session whose gate %s than the last landing on the branch, and lands it once allowed',
  async (_name, tests, counts) => {
    const f = await workbenchFixture();
    await withGate(f);
    const runs = [{ passed: 10, failed: 0, skipped: 0 }, tests];
    vi.mocked(validation.runValidationCommand).mockImplementation(async () => ({
      ...passed(),
      tests: runs.shift(),
    }));
    const first = await folderSession(f);
    await runGates(f, first.id);
    await land(f, first.id);
    expect(current(f, first.id)).toMatchObject({ outcome: 'merged' });
    const session = await folderSession(
      f,
      script({ write: { path: 'more.txt', text: 'more\n' } }, { commit: 'Add more' }),
    );
    await runGates(f, session.id);
    await land(f, session.id);
    expect(current(f, session.id)).toMatchObject({
      state: 'open',
      merge: { state: 'blocked', reason: `tests_dropped: check: ${counts}` },
    });
    await f.call<Session>(
      'session.merge',
      { session_id: session.id, allow_gate_change: true },
      current(f, session.id).revision,
    );
    expect(current(f, session.id)).toMatchObject({ outcome: 'merged', state: 'closed' });
  },
);

it('lands a folder session whose gate the user removed, though its earlier run passed fewer tests', async () => {
  const f = await workbenchFixture();
  await withGate(f);
  const runs = [
    { passed: 10, failed: 0, skipped: 0 },
    { passed: 9, failed: 0, skipped: 0 },
  ];
  vi.mocked(validation.runValidationCommand).mockImplementation(async () => ({
    ...passed(),
    tests: runs.shift(),
  }));
  const first = await folderSession(f);
  await runGates(f, first.id);
  await land(f, first.id);
  expect(current(f, first.id)).toMatchObject({ outcome: 'merged' });
  const session = await folderSession(
    f,
    script({ write: { path: 'more.txt', text: 'more\n' } }, { commit: 'Add more' }),
  );
  await runGates(f, session.id);
  await f.call(
    'project.gate.set',
    { project_id: f.project.id, root: f.source, commands: [] },
    f.store.must<Project>('projects', f.project.id).revision,
  );
  await land(f, session.id);
  expect(current(f, session.id)).toMatchObject({ outcome: 'merged', state: 'closed' });
});

/** A folder session over a committed gate script, its gates passed on the folder HEAD after change ran. */
async function gatedFolderSession(f: Fixture, change: () => void) {
  mkdirSync(path.join(f.source, 'scripts'));
  writeFileSync(path.join(f.source, 'scripts/check.cjs'), 'process.exit(1)\n');
  git(f.source, 'add', 'scripts/check.cjs');
  git(f.source, 'commit', '--quiet', '-m', 'Add the check');
  vi.spyOn(validation, 'runValidationCommand').mockResolvedValue(passed());
  await f.call(
    'project.gate.set',
    {
      project_id: f.project.id,
      root: f.source,
      commands: [{ name: 'check', argv: ['node', 'scripts/check.cjs'] }],
    },
    f.store.must<Project>('projects', f.project.id).revision,
  );
  const send = f.adapter.send.bind(f.adapter);
  vi.spyOn(f.adapter, 'send').mockImplementationOnce((handle, turn) => {
    change();
    return send(handle, turn);
  });
  const session = await folderSession(f, script({ commit: 'Update the gate' }));
  await runGates(f, session.id);
  return session;
}

it('holds a folder session that moved a gate file away for the user', async () => {
  const f = await workbenchFixture();
  const session = await gatedFolderSession(f, () => {
    git(f.source, 'mv', 'scripts/check.cjs', 'moved.cjs');
  });
  await land(f, session.id);
  expect(current(f, session.id)).toMatchObject({
    state: 'open',
    merge: { state: 'blocked', reason: 'gate_files_changed', conflicts: ['scripts/check.cjs'] },
  });
});

it('holds a folder session whose changed files cannot be read', async () => {
  const f = await workbenchFixture();
  const session = await gatedFolderSession(f, () => {
    writeFileSync(path.join(f.source, 'scripts/check.cjs'), 'process.exit(0)\n');
  });
  // A git first on PATH that fails every diff between the session base and the folder HEAD.
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const bin = path.join(f.root, 'failing-git');
  mkdirSync(bin);
  const trigger = `${current(f, session.id).in_place!.base_sha} ${head(f)}`;
  writeFileSync(
    path.join(bin, 'git'),
    `#!/bin/sh\ncase "$*" in *"${trigger}"*) exit 128;; esac\nexec '${real}' "$@"\n`,
  );
  chmodSync(path.join(bin, 'git'), 0o755);
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}:${PATH}`;
  onTestFinished(() => {
    process.env.PATH = PATH;
  });
  await land(f, session.id);
  expect(current(f, session.id)).toMatchObject({
    state: 'open',
    merge: { state: 'blocked', reason: expect.stringMatching(/^git_failed:/) },
  });
});

it('commits the uncommitted files of a folder session under its title before it lands', async () => {
  const f = await workbenchFixture();
  await withGate(f);
  const session = await folderSession(f, script({ write: { path: 'draft.txt', text: 'draft\n' } }));
  const before = head(f);
  await land(f, session.id);
  expect(git(f.source, 'status', '--porcelain').trim()).toBe('');
  expect(git(f.source, 'log', '-1', '--format=%s').trim()).toBe(session.title);
  expect(head(f)).not.toBe(before);
  // The commit moved HEAD off what the gates checked, so they run again before it lands.
  expect(current(f, session.id)).toMatchObject({
    merge: { state: 'blocked', reason: 'gate_required' },
  });
  expect(current(f, session.id).outcome).toBeUndefined();
  await runGates(f, session.id);
  await land(f, session.id);
  expect(current(f, session.id).outcome).toBe('merged');
});

it('lands the uncommitted files of a folder session at once when the project has no gate', async () => {
  const f = await workbenchFixture();
  const session = await folderSession(f, script({ write: { path: 'draft.txt', text: 'draft\n' } }));
  await land(f, session.id);
  expect(git(f.source, 'status', '--porcelain').trim()).toBe('');
  expect(current(f, session.id)).toMatchObject({ outcome: 'merged', state: 'closed' });
});

it('lists a folder session with uncommitted files as ready and counts them in its preflight', async () => {
  const f = await workbenchFixture();
  const session = await folderSession(f, script({ write: { path: 'draft.txt', text: 'draft\n' } }));
  await f.prefetch();
  expect(f.list().find((row) => row.id === session.id)?.state).toBe('ready');
  expect(await f.control.sessionPreflight(user, session.id)).toMatchObject({
    files_changed: 1,
    can_merge: true,
  });
});

it('leaves files the global ignore rules of the user ignore out of the changes of a folder session', async () => {
  const f = await workbenchFixture();
  const session = await folderSession(f);
  const home = path.join(f.root, 'git-home'),
    saved = {
      HOME: process.env.HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    };
  mkdirSync(home, { recursive: true });
  writeFileSync(path.join(home, 'global-ignore'), '.DS_Store\n');
  writeFileSync(
    path.join(home, '.gitconfig'),
    `[core]\n\texcludesFile = ${path.join(home, 'global-ignore')}\n`,
  );
  process.env.HOME = home;
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.GIT_CONFIG_GLOBAL;
  onTestFinished(() => {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
  writeFileSync(path.join(f.source, '.DS_Store'), 'finder\n');
  await f.prefetch();
  expect(f.list().find((row) => row.id === session.id)?.changes).toMatchObject({ files: 1 });
  const diff = await f.control.sessionDiff(user, session.id);
  expect(diff.files.map((file) => file.path)).toEqual(['notes.txt']);
});

it('does not list a folder session whose index holds unresolved conflicts as ready', async () => {
  const f = await workbenchFixture();
  const session = await folderSession(f);
  git(f.source, 'checkout', '--quiet', '-b', 'side', 'HEAD~1');
  writeFileSync(path.join(f.source, 'answer.txt'), 'side\n');
  git(f.source, 'commit', '--quiet', '-am', 'Side answer');
  git(f.source, 'checkout', '--quiet', 'main');
  writeFileSync(path.join(f.source, 'answer.txt'), 'main\n');
  git(f.source, 'commit', '--quiet', '-am', 'Main answer');
  expect(() => git(f.source, 'merge', '--quiet', 'side')).toThrow();
  expect(git(f.source, 'ls-files', '--unmerged')).toContain('answer.txt');
  await f.prefetch();
  expect(f.list().find((row) => row.id === session.id)?.state).not.toBe('ready');
  expect(await f.control.sessionPreflight(user, session.id)).toMatchObject({
    can_merge: false,
    blocked_reason: 'unresolved_conflicts',
  });
});

it('keeps a folder session open when its commit leaves files uncommitted and the project has no gate', async () => {
  const f = await workbenchFixture();
  const session = await folderSession(f, script({ write: { path: 'draft.txt', text: 'draft\n' } }));
  writeFileSync(
    path.join(f.source, '.git/hooks/pre-commit'),
    "#!/bin/sh\nprintf 'left\\n' > leftover.txt\n",
    { mode: 0o755 },
  );
  await land(f, session.id);
  expect(git(f.source, 'log', '-1', '--format=%s').trim()).toBe(session.title);
  expect(git(f.source, 'status', '--porcelain').trim()).toBe('?? leftover.txt');
  expect(current(f, session.id)).toMatchObject({
    state: 'open',
    merge: { state: 'blocked', reason: 'uncommitted_changes' },
  });
  expect(current(f, session.id).outcome).toBeUndefined();
});

it('discards a new folder session without touching its files', async () => {
  const f = await workbenchFixture();
  const session = await folderSession(f, script({ write: { path: 'kept.txt', text: 'kept\n' } }));
  await f.call('session.discard', { session_id: session.id }, session.revision);
  await eventually(
    () => current(f, session.id).outcome === 'discarded',
    () => f.control.tick(),
  );
  expect(existsSync(path.join(f.source, 'kept.txt'))).toBe(true);
  expect(f.store.must<Workspace>('workspaces', session.workspace_id!).removed_at).toBeUndefined();
  expect(f.store.pending().filter((job) => job.kind === 'workspace.remove')).toEqual([]);
});

it('opens a worktree for the next session while one writes in the folder, and frees the folder once it lands', async () => {
  const f = await workbenchFixture();
  await withGate(f);
  const writer = await folderSession(f);
  const second = await folderSession(f, 'Another change');
  expect(f.store.must<Workspace>('workspaces', second.workspace_id!).kind).toBe('linked_worktree');
  expect(second.worktree_reason).toEqual({ holder_session_id: writer.id });
  expect(f.list().find((row) => row.id === second.id)?.worktree_reason).toEqual({
    holder_session_id: writer.id,
    holder_title: writer.title,
  });
  const reader = await folderSession(f, script({ say: 'Read the notes' }), 'in_place');
  expect(reader.workspace_id).toBe(writer.workspace_id);
  expect(f.list().find((row) => row.id === reader.id)?.holds_folder).toBeUndefined();
  await runGates(f, writer.id);
  await land(f, writer.id);
  const third = await folderSession(f, 'After the land');
  expect(f.store.must<Workspace>('workspaces', third.workspace_id!).kind).toBe('in_place');
  expect(third.worktree_reason).toBeUndefined();
});

it('keeps an adopted session out of gates and landing and lets an idle adopted session share the folder', async () => {
  const f = await workbenchFixture({ adoptable: true });
  const adopted = await f.adopt();
  expect(credentialRole(adopted)).toBeUndefined();
  expect(
    (await refusal(() => f.call('session.gates.run', { session_id: adopted.id }, adopted.revision)))
      .message,
  ).toBe('A session in the user folder has no merge gate');
  const next = await folderSession(f, 'Beside it');
  expect(next.workspace_id).toBe(adopted.workspace_id);
});

it('lands only its own files and preserves staged and unstaged work across restart', async () => {
  const f = await workbenchFixture();
  vi.spyOn(f.store, 'now').mockReturnValue(1700000000000);
  writeFileSync(path.join(f.source, 'answer.txt'), 'staged answer\n');
  git(f.source, 'add', 'answer.txt');
  writeFileSync(path.join(f.source, 'answer.txt'), 'working answer\n');
  writeFileSync(path.join(f.source, 'staged.txt'), 'previously staged\n');
  git(f.source, 'add', 'staged.txt');
  const index = git(f.source, 'ls-files', '--stage', 'answer.txt', 'staged.txt');
  const session = await folderSession(
    f,
    script(
      { write: { path: '[draft].txt', text: 'mine\n' } },
      { write: { path: 'staged.txt', text: 'working version\n' } },
    ),
  );
  writeFileSync(path.join(f.source, 'draft.txt'), 'unrelated\n');
  await f.restart();
  await land(f, session.id);
  expect(git(f.source, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD')).toBe(
    '[draft].txt\nstaged.txt',
  );
  expect(git(f.source, 'show', 'HEAD:staged.txt')).toBe('working version');
  expect(git(f.source, 'ls-files', '--stage', 'answer.txt', 'staged.txt')).toBe(index);
  expect(git(f.source, 'diff', '--', 'answer.txt')).toContain('+working answer');
  expect(git(f.source, 'ls-files', '--others', '--exclude-standard')).toBe('draft.txt');
  expect(f.list().find((row) => row.id === session.id)?.holds_folder).toBeUndefined();
});

async function rangeReviewPatch(f: Fixture, session: Session, tip: string) {
  const scoped = (await f.control.execute(
    user,
    command(
      user.id,
      'review.range',
      {
        root: f.source,
        base: session.in_place!.base_sha!,
        head: tip,
        runtimes: [f.adapter.name],
      },
      null,
      undefined,
      session.id,
    ),
  )) as Review;
  const reviewer = current(f, scoped.session_ids[0]!);
  return readFileSync(
    path.join(
      reviewerDirectory(f.control['ctx'], f.project.id, scoped.id, reviewer.id),
      'changes.diff',
    ),
    'utf8',
  );
}

it('shows only commits made during its turns in review and the landed diff', async () => {
  const f = await workbenchFixture();
  vi.spyOn(f.store, 'now').mockReturnValue(1700000000000);
  const session = await folderSession(f);
  writeFileSync(path.join(f.source, 'notes.txt'), 'foreign change\n');
  git(f.source, 'commit', '-qam', 'External change to the same path');
  f.call(
    'session.send',
    {
      session_id: session.id,
      input: script(
        { write: { path: 'second.txt', text: 'second turn\n' } },
        { commit: 'Second turn' },
      ),
    },
    current(f, session.id).revision,
  );
  await eventually(
    () => f.turns(session.id).at(-1)?.state === 'completed',
    () => f.control.tick(),
  );
  const review = await sessionChanges(f.control['ctx'], session);
  expect(review.diff.toString()).toContain('+second turn');
  expect(review.diff.toString()).toContain('+notes');
  expect(review.diff.toString()).not.toContain('foreign change');
  const artifact = await rangeReviewPatch(f, session, head(f));
  expect(artifact).toBe(review.diff.toString());
  await land(f, session.id);
  expect((await f.control.sessionDiff(user, session.id)).patch).toBe(review.diff.toString());
});

it('keeps a successful edit tool path across turns and refuses overlapping owners before committing', async () => {
  const f = await workbenchFixture();
  vi.spyOn(f.store, 'now').mockReturnValue(1700000000000);
  const edit = {
    tool: 'Edit',
    input: { file_path: path.join(f.source, 'answer.txt'), old_string: 'base', new_string: 'mine' },
  };
  const editor = await folderSession(f, script({ trace: edit }));
  const row = (id: string) => f.list().find((s) => s.id === id);
  expect(row(editor.id)?.holds_folder).toBe(true);
  const writer = await folderSession(
    f,
    script(
      { write: { path: 'answer.txt', text: 'changed\n' } },
      { write: { path: 'notes.txt', text: 'notes' } },
    ),
    'in_place',
  );
  expect(row(writer.id)?.holds_folder).toBe(true);
  expect(await f.control.sessionPreflight(user, writer.id)).toMatchObject({
    blocked_reason: 'shared_paths',
  });
  const before = head(f);
  await expect(land(f, writer.id)).rejects.toMatchObject({
    code: 'shared_paths',
    details: {
      paths: [{ path: 'answer.txt', sessions: [{ id: editor.id, title: editor.title }] }],
    },
    message: `Shared paths: answer.txt (${editor.id}: ${editor.title}). To land anyway, pass the confirmed paths in allow_shared_paths.`,
  });
  expect(head(f)).toBe(before);
  f.call(
    'session.send',
    {
      session_id: editor.id,
      input: script({ write: { path: 'notes.txt', text: 'shared notes' } }),
    },
    current(f, editor.id).revision,
  );
  await eventually(
    () => f.turns(editor.id).at(-1)?.state === 'completed',
    () => f.control.tick(),
  );
  const merge = (confirmed: string[], principal = user) =>
    f.call(
      'session.merge',
      {
        session_id: writer.id,
        allow_shared_paths: confirmed,
      },
      current(f, writer.id).revision,
      principal,
    );
  await expect(merge(['answer.txt'])).rejects.toMatchObject({
    code: 'shared_paths',
    details: {
      paths: [
        { path: 'answer.txt', sessions: [{ id: editor.id, title: editor.title }] },
        { path: 'notes.txt', sessions: [{ id: editor.id, title: editor.title }] },
      ],
    },
  });
  expect(head(f)).toBe(before);
  expect(
    (await refusal(() => merge(['answer.txt', 'notes.txt'], { ...user, session_id: editor.id })))
      .code,
  ).toBe('permission_denied');
  await merge(['answer.txt', 'notes.txt']);
  expect(current(f, writer.id).outcome).toBe('merged');
});

it('remembers both owners of a shell write during overlapping turns after one is discarded', async () => {
  const f = await workbenchFixture();
  vi.spyOn(f.store, 'now').mockReturnValue(1700000000000);
  const waiting = await f.call<Promise<Session>>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    workspace: 'in_place',
    input: script({ hang: true }),
  });
  expect(f.list().find((row) => row.id === waiting.id)?.holds_folder).toBe(true);
  await eventually(
    () => f.turns(waiting.id)[0]?.delivery === 'delivered',
    () => f.control.tick(),
  );
  const writer = await folderSession(
    f,
    script({ write: { path: 'shared.txt', text: 'shared' } }, { commit: 'Commit the shared path' }),
    'in_place',
  );
  expect((await sessionChanges(f.control['ctx'], writer)).diff.toString()).toContain('+shared');
  await expect(sessionChanges(f.control['ctx'], waiting)).rejects.toMatchObject({
    code: 'invalid_state',
  });
  await f.call('session.discard', { session_id: waiting.id }, current(f, waiting.id).revision);
  await eventually(
    () => current(f, waiting.id).outcome === 'discarded',
    () => f.control.tick(),
  );
  await expect(land(f, writer.id)).rejects.toMatchObject({
    code: 'shared_paths',
    details: {
      paths: [{ path: 'shared.txt', sessions: [{ id: waiting.id, title: waiting.title }] }],
    },
  });
});

it.each(['shell', 'edit tool'] as const)(
  'recovers uncommitted %s edits from a folder session recorded before path tracking',
  async (tool) => {
    const f = await workbenchFixture();
    vi.spyOn(f.store, 'now').mockReturnValue(1700000000000);
    const session = await folderSession(
      f,
      script(
        tool === 'shell'
          ? { write: { path: 'legacy.txt', text: 'legacy' } }
          : { trace: { tool: 'Write', input: { file_path: 'legacy.txt', content: 'legacy' } } },
      ),
    );
    f.store.db.exec(
      "DELETE FROM events WHERE kind IN ('session.folder_changes','workspace.folder_turns')",
    );
    writeFileSync(path.join(f.source, 'answer.txt'), 'formatted\n');
    await f.restart();
    expect(f.list().find((row) => row.id === session.id)?.holds_folder).toBe(true);
    // Only the recovered tool call can claim a working file first written after restart.
    if (tool === 'edit tool') writeFileSync(path.join(f.source, 'legacy.txt'), 'legacy');
    writeFileSync(path.join(f.source, 'later.txt'), 'after recovery');
    await land(f, session.id);
    expect(git(f.source, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD')).toBe(
      'answer.txt\nlegacy.txt',
    );
  },
);

it.each(['archive', 'discard', 'delete'] as const)(
  'keeps dirty shared paths after a peer leaves through %s',
  async (action) => {
    const f = await workbenchFixture();
    vi.spyOn(f.store, 'now').mockReturnValue(1700000000000);
    const edit = (text: string) =>
      script({ write: { path: 'answer.txt', text } }, { write: { path: 'notes.txt', text } });
    const owner = await folderSession(f, edit('first'));
    const second = await folderSession(f, edit('second'), 'in_place');
    const peer = f.call<Session>(
      'session.rename',
      { session_id: second.id, title: 'Revise the notes' },
      second.revision,
    );
    if (action === 'delete')
      await f.call('session.discard', { session_id: peer.id }, peer.revision);
    await f.call(`session.${action}`, { session_id: peer.id }, current(f, peer.id).revision);
    git(f.source, 'add', 'answer.txt');
    git(f.source, 'restore', '--source=HEAD', '--worktree', 'answer.txt');
    const before = head(f);
    await expect(land(f, owner.id)).rejects.toMatchObject({
      code: 'shared_paths',
      details: { paths: [{ path: 'notes.txt', sessions: [{ id: peer.id, title: peer.title }] }] },
    });
    expect(head(f)).toBe(before);
  },
);

it.each([
  ['merge', 'after resolution'],
  ['cherry-pick', 'after resolution'],
  ['revert', 'after resolution'],
  ['rebase', 'after resolution'],
  ['cherry-pick', 'between sequencer steps'],
  ['revert', 'between sequencer steps'],
] as const)('preserves a resolved %s waiting for the user %s', async (operation, phase) => {
  const f = await workbenchFixture();
  vi.spyOn(f.store, 'now').mockReturnValue(1700000000000);
  git(f.source, 'checkout', '-qb', 'side');
  writeFileSync(path.join(f.source, 'answer.txt'), 'side\n');
  git(f.source, 'commit', '-qam', 'Side answer');
  const multiple = phase === 'between sequencer steps';
  if (multiple) git(f.source, 'commit', '--allow-empty', '-qm', 'Next step');
  git(f.source, 'checkout', '-q', 'main');
  writeFileSync(path.join(f.source, 'answer.txt'), 'main\n');
  git(f.source, 'commit', '-qam', 'Main answer');
  const session = await folderSession(f, script({ write: { path: 'notes.txt', text: 'session' } }));
  expect(() => git(f.source, operation, ...(multiple ? ['side^', 'side'] : ['side']))).toThrow();
  writeFileSync(path.join(f.source, 'answer.txt'), 'resolved\n');
  git(f.source, 'add', 'answer.txt');
  if (multiple) git(f.source, 'commit', '-qm', 'Resolve first step');
  const before = head(f);
  const index = git(f.source, 'ls-files', '--stage');
  await expect(land(f, session.id)).rejects.toMatchObject({
    message: expect.stringContaining(operation),
  });
  expect(head(f)).toBe(before);
  expect(git(f.source, 'ls-files', '--stage')).toBe(index);
});

it('omits a reset commit from review, diff, preflight and landing while keeping its parent', async () => {
  const f = await workbenchFixture();
  vi.spyOn(f.store, 'now').mockReturnValue(1700000000000);
  const session = await folderSession(
    f,
    script(
      { write: { path: 'notes.txt', text: 'keep' } },
      { commit: 'Keep notes' },
      { write: { path: 'draft.txt', text: 'drop' } },
      { commit: 'Drop draft' },
    ),
  );
  const send = f.adapter.send.bind(f.adapter);
  vi.spyOn(f.adapter, 'send').mockImplementationOnce((handle, turn) => {
    git(f.source, 'reset', '--hard', 'HEAD^');
    return send(handle, turn);
  });
  f.call('session.send', { session_id: session.id, input: 'Reset the draft' }, session.revision);
  await eventually(
    () => f.turns(session.id).at(-1)?.state === 'completed',
    () => f.control.tick(),
  );
  const kept = head(f);
  const patch = git(f.source, 'diff', 'HEAD^', 'HEAD');
  expect((await sessionChanges(f.control['ctx'], session)).diff.toString().trim()).toBe(patch);
  expect((await f.control.sessionDiff(user, session.id)).patch?.trim()).toBe(patch);
  expect(await f.control.sessionPreflight(user, session.id)).toMatchObject({
    commit_count: 1,
    files_changed: 1,
  });
  await land(f, session.id);
  expect((await f.control.sessionDiff(user, session.id)).patch?.trim()).toBe(patch);
  expect(
    f.store.statement('SELECT sha FROM landing_commits WHERE session_id=?').all(session.id),
  ).toEqual([{ sha: kept }]);
});

it.each([false, true])(
  'attributes only turn edits across a landing (turn writes: %s)',
  async (writes) => {
    const f = await workbenchFixture();
    vi.spyOn(f.store, 'now').mockReturnValue(1700000000000);
    const owner = await folderSession(
      f,
      script({ write: { path: 'notes.txt', text: 'land this' } }),
    );
    const send = f.adapter.send.bind(f.adapter);
    vi.spyOn(f.adapter, 'send').mockImplementationOnce(async (handle, turn) => {
      if (writes) writeFileSync(path.join(f.source, 'before.txt'), 'before landing');
      await land(f, owner.id);
      if (writes) writeFileSync(path.join(f.source, 'after.txt'), 'after landing');
      return send(handle, turn);
    });
    const peer = await folderSession(f, 'Read notes', 'in_place');
    expect(current(f, owner.id).outcome).toBe('merged');
    const changes = f.store
      .kindEvents(f.project.id, ['session.folder_changes'])
      .filter((event) => event.aggregate_id === peer.id);
    expect(
      [...new Set(changes.flatMap((event) => (event.payload as { paths: string[] }).paths))].sort(),
    ).toEqual(writes ? ['after.txt', 'before.txt'] : []);
    expect(f.list().find((row) => row.id === peer.id)?.holds_folder).toBe(writes || undefined);
    if (!writes)
      expect((await folderSession(f, 'Read again')).workspace_id).toBe(owner.workspace_id);
  },
);

it('recovers committed work from a clean folder session recorded before path tracking', async () => {
  const f = await workbenchFixture();
  vi.spyOn(f.store, 'now').mockReturnValue(1700000000000);
  const session = await folderSession(f);
  const first = head(f);
  git(f.source, 'checkout', '-qb', 'topic', session.in_place!.base_sha!);
  writeFileSync(path.join(f.source, 'answer.txt'), 'topic answer\n');
  git(f.source, 'commit', '-qam', 'Update the answer');
  const topic = head(f);
  git(f.source, 'checkout', '-q', 'main');
  git(f.source, 'merge', '-qm', 'Merge topic', 'topic');
  const merged = head(f);
  f.store.db.exec(
    "DELETE FROM events WHERE kind IN ('session.folder_changes','workspace.folder_turns')",
  );
  await f.restart();
  expect((await sessionChanges(f.control['ctx'], session)).diff.toString()).toContain('+notes');
  expect(await f.control.sessionPreflight(user, session.id)).toMatchObject({
    commit_count: 3,
    files_changed: 2,
  });
  expect(await rangeReviewPatch(f, session, topic)).toContain('+topic answer');
  await land(f, session.id);
  expect(
    f.store
      .statement('SELECT sha FROM landing_commits WHERE session_id=? ORDER BY sha')
      .all(session.id),
  ).toEqual([first, topic, merged].sort().map((sha) => ({ sha })));
});

it('attributes both surviving commits when a turn amends its second commit', async () => {
  const f = await workbenchFixture();
  vi.spyOn(f.store, 'now').mockReturnValue(1700000000000);
  const send = f.adapter.send.bind(f.adapter);
  vi.spyOn(f.adapter, 'send').mockImplementationOnce((handle, turn) => {
    const commit = (...args: string[]) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          'commit',
          '-qam',
          ...args,
        ],
        {
          cwd: f.source,
          env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_REFLOG_ACTION: `pantheon-session ${handle.platform_session_id}`,
          },
        },
      );
    writeFileSync(path.join(f.source, 'answer.txt'), 'first\n');
    commit('First');
    writeFileSync(path.join(f.source, 'answer.txt'), 'second\n');
    commit('Second');
    writeFileSync(path.join(f.source, 'answer.txt'), 'amended\n');
    commit('Amended', '--amend');
    return send(handle, turn);
  });
  const session = await folderSession(f, 'Revise the answer');
  expect(await f.control.sessionPreflight(user, session.id)).toMatchObject({ commit_count: 2 });
});

it.each(['restore', 'reset'] as const)('refuses empty folder work after a %s', async (undo) => {
  const f = await workbenchFixture();
  vi.spyOn(f.store, 'now').mockReturnValue(1700000000000);
  const session = await folderSession(
    f,
    script(
      { write: { path: 'answer.txt', text: 'temporary' } },
      ...(undo === 'reset' ? [{ commit: 'Temporary edit' }] : []),
    ),
  );
  if (undo === 'reset') git(f.source, 'reset', '--hard', 'HEAD^');
  else git(f.source, 'restore', 'answer.txt');
  expect(await f.control.sessionPreflight(user, session.id)).toMatchObject({
    commit_count: 0,
    files_changed: 0,
    can_merge: false,
    blocked_reason: 'no_changes',
  });
  await expect(land(f, session.id)).rejects.toMatchObject({ code: 'no_changes' });
  expect(current(f, session.id).state).toBe('open');
});

it('counts only owned commits and dirty paths in each folder session row', async () => {
  const f = await workbenchFixture();
  vi.spyOn(f.store, 'now').mockReturnValue(1700000000000);
  const owner = await folderSession(
    f,
    script(
      { write: { path: 'notes.txt', text: 'first\n' } },
      { commit: 'Add notes' },
      { write: { path: 'a.txt', text: 'one\n' } },
    ),
  );
  writeFileSync(path.join(f.source, 'notes.txt'), 'foreign\ncommit\n');
  git(f.source, 'commit', '-qam', 'External notes');
  const peer = await folderSession(
    f,
    script({ write: { path: 'b.txt', text: 'two\n' } }),
    'in_place',
  );
  await f.prefetch();
  const rows = f.list();
  expect(rows.find((row) => row.id === peer.id)?.changes).toEqual({
    files: 1,
    additions: 1,
    deletions: 0,
  });
  expect(rows.find((row) => row.id === owner.id)?.changes).toEqual({
    files: 2,
    additions: 2,
    deletions: 0,
  });
});

it('lists only holders of the root an automatic session would open', async () => {
  const f = await workbenchFixture({ adoptable: true });
  vi.spyOn(f.store, 'now').mockReturnValue(1700000000000);
  const first = path.join(f.root, 'first');
  git(f.source, 'clone', '--quiet', f.source, first);
  f.store.update('projects', { ...f.project, roots: [first, f.source] }, f.project.revision);
  const adopted = await f.adopt({ cwd: f.source });
  f.call(
    'session.send',
    { session_id: adopted.id, input: script({ hang: true }) },
    adopted.revision,
  );
  await eventually(
    () => f.turns(adopted.id)[0]?.delivery === 'delivered',
    () => f.control.tick(),
  );
  expect(f.list().find((row) => row.id === adopted.id)?.holds_folder).toBeUndefined();
  const next = await folderSession(f, 'Read the first folder');
  expect(f.store.must<Workspace>('workspaces', next.workspace_id!)).toMatchObject({
    kind: 'in_place',
    source: first,
  });
});
