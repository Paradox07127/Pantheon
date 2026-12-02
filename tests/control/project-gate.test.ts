import { insideSandbox, awaitWorkspaceReady } from '../helpers.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { FixtureAdapter } from '@pantheon/adapters';
import { Control } from '@pantheon/control';
import type { Principal, Project, Session, SessionTurn } from '@pantheon/domain';
import { command, type CommandType } from '@pantheon/protocol';
import { ArtifactFiles, Store } from '@pantheon/store';
import { eventually, user } from '../helpers.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args],
    {
      cwd,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Landing Fixture',
        GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
        GIT_COMMITTER_NAME: 'Landing Fixture',
        GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  ).trim();
}

function commit(repository: string, name = 'new.txt', contents = 'accepted\n') {
  writeFileSync(path.join(repository, name), contents);
  git(repository, 'add', '--', name);
  git(repository, 'commit', '--quiet', '-m', `Update ${name}`);
  return git(repository, 'rev-parse', 'HEAD');
}

async function gateFixture() {
  const cache = path.join(process.cwd(), 'node_modules/.cache');
  mkdirSync(cache, { recursive: true });
  const root = mkdtempSync(path.join(cache, 'pantheon-gate-')),
    source = path.join(root, 'project/source'),
    workspaceRoot = path.join(root, 'managed'),
    database = path.join(root, 'state/control.sqlite');
  mkdirSync(source, { recursive: true });
  mkdirSync(workspaceRoot);
  git(source, 'init', '--quiet', '--initial-branch=main');
  writeFileSync(path.join(source, 'answer.txt'), 'base\n');
  git(source, 'add', '.');
  git(source, 'commit', '--quiet', '-m', 'Initial files');
  const base = git(source, 'rev-parse', 'HEAD'),
    adapter = new FixtureAdapter(5),
    files = new ArtifactFiles(path.join(root, 'state/artifacts'));
  let store = new Store(database),
    control = new Control(store, files, [adapter], undefined, { workspaceRoot });
  const releases: string[] = [];
  cleanups.push(async () => {
    for (const file of releases)
      if (existsSync(path.dirname(file))) writeFileSync(file, 'release\n');
    await control.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const call = <T = unknown>(
    type: CommandType,
    input: Record<string, unknown>,
    revision: number | null = null,
    principal: Principal = user,
  ) => control.execute(principal, command(principal.id, type, input, revision)) as T;
  const project = await call<Project>('project.open', {
    name: 'Landing project',
    roots: [source],
  });
  let session: Session | undefined;
  const current = () => store.must<Session>('sessions', session!.id);
  const events = (kind: string) => store.events().filter((event) => event.kind === kind);
  const create = (input: string) =>
    call<Promise<Session>>('session.create', {
      project_id: project.id,
      runtime: adapter.name,
      input,
    });
  const idle = (sessionId: string) =>
    store.must<Session>('sessions', sessionId).state === 'open' &&
    store
      .list<SessionTurn>('session_turns')
      .some((turn) => turn.session_id === sessionId && turn.state === 'completed');
  return {
    releases,
    source,
    base,
    project,
    call,
    current,
    events,
    create,
    get store() {
      return store;
    },
    get control() {
      return control;
    },
    installGate(commands: { name: string; argv: string[]; timeout_ms?: number }[]) {
      const current = store.must<Project>('projects', project.id);
      store.update(
        'projects',
        { ...current, gates: { [current.roots[0]!]: commands } },
        current.revision,
      );
    },
    /** Opens the session whose worktree the gate checks and waits until its first turn ends. */
    async open() {
      session = await create('Change the answer');
      const workspace = await awaitWorkspaceReady(control, session.workspace_id!);
      await eventually(
        () => idle(session!.id),
        () => control.tick(),
      );
      return workspace;
    },
    merge() {
      return call<Session>('session.merge', { session_id: session!.id }, current().revision);
    },
    async settle() {
      await eventually(
        () => current().merge?.state !== 'running',
        () => control.tick(),
        10000,
      );
    },
    async restart() {
      await control.shutdown();
      store.close();
      store = new Store(database);
      control = new Control(store, files, [adapter], undefined, { workspaceRoot });
      await control.recover();
    },
  };
}

it('sets and clears a user gate with project revisions, events and unchanged authority', async () => {
  const f = await gateFixture(),
    root = f.project.roots[0]!;
  // A gate belongs to a folder that is itself a git checkout.
  git(root, 'init', '--quiet', '--initial-branch=main');
  const commands = [{ name: 'Verify answer', argv: [process.execPath, '-e', 'process.exit(0)'] }],
    sent = command(
      user.id,
      'project.gate.set',
      { project_id: f.project.id, root, commands },
      f.project.revision,
    ),
    next = (await f.control.execute(user, sent)) as Project;
  expect(next).toMatchObject({
    gates: { [root]: commands },
    revision: f.project.revision + 1,
  });
  expect(f.control.execute(user, sent)).toEqual(next);
  expect(f.events('project.gate_set')).toMatchObject([
    { aggregate_id: f.project.id, causation_id: sent.command_id, payload: { root, commands } },
  ]);
  expect(() =>
    f.call('project.gate.set', { project_id: f.project.id, root: f.project.roots[0]!, commands }),
  ).toThrowError(expect.objectContaining({ code: 'revision_conflict' }));
  expect(() =>
    f.call(
      'project.gate.set',
      { project_id: f.project.id, root: f.project.roots[0]!, commands },
      f.project.revision,
    ),
  ).toThrowError(expect.objectContaining({ code: 'revision_conflict' }));
  const cleared = await f.call<Project>(
    'project.gate.set',
    { project_id: f.project.id, root: f.project.roots[0]!, commands: [] },
    next.revision,
  );
  expect(cleared).not.toHaveProperty('gates');
  expect(f.events('project.gate_set')).toHaveLength(2);
  await f.restart();
  expect(f.store.must<Project>('projects', f.project.id)).toEqual(cleared);
});

it.each(['planner', 'writer', 'reviewer'] as const)('refuses a gate set by a %s', async (role) => {
  const f = await gateFixture();
  expect(() =>
    f.call(
      'project.gate.set',
      { project_id: f.project.id, root: f.project.roots[0]!, commands: [] },
      f.project.revision,
      {
        id: 'agent',
        role,
      },
    ),
  ).toThrowError(expect.objectContaining({ code: 'permission_denied' }));
});

it.skipIf(insideSandbox)(
  'runs passing gates in order at the session commit in a disposable candidate and merges',
  async () => {
    const f = await gateFixture(),
      clone = await f.open(),
      target = commit(clone.path),
      commands = [
        {
          name: 'Read candidate',
          argv: [
            process.execPath,
            '-e',
            "const fs = require('node:fs'); fs.writeFileSync('gate-order', 'first'); process.stdout.write(fs.readFileSync('new.txt'));",
          ],
        },
        {
          name: 'Check order',
          argv: [
            process.execPath,
            '-e',
            "const fs = require('node:fs'); if (fs.readFileSync('gate-order', 'utf8') !== 'first') process.exit(1); process.stdout.write(process.cwd());",
          ],
        },
      ];
    f.installGate(commands);
    await f.merge();
    await f.settle();
    expect(f.events('session.gate_checked')).toMatchObject([
      {
        aggregate_id: f.current().id,
        project_id: f.project.id,
        payload: {
          workspace_id: clone.id,
          commit: target,
          results: commands.map((command, index) => ({
            ...command,
            exit_code: 0,
            duration_ms: expect.any(Number),
            timed_out: false,
            output: index ? expect.stringContaining('pantheon-gate-') : 'accepted\n',
          })),
        },
      },
    ]);
    expect(f.current()).toMatchObject({ state: 'closed', outcome: 'merged' });
    expect(git(f.source, 'rev-parse', 'HEAD')).toBe(target);
    expect(existsSync(path.join(f.source, 'gate-order'))).toBe(false);
    expect(f.events('session.gate_checked')[0]!.sequence).toBeLessThan(
      f.events('session.merged')[0]!.sequence,
    );
  },
);

it.skipIf(insideSandbox)(
  'blocks on the first failed gate with combined output and leaves the source untouched',
  async () => {
    const f = await gateFixture(),
      clone = await f.open(),
      target = commit(clone.path),
      before = git(f.source, 'show-ref'),
      commands = [
        { name: 'First', argv: [process.execPath, '-e', "process.stdout.write('passed')"] },
        {
          name: 'Fail',
          argv: [
            process.execPath,
            '-e',
            "process.stdout.write('out', () => { process.stderr.write('err', () => process.exit(7)); });",
          ],
        },
        {
          name: 'Must not run',
          argv: [process.execPath, '-e', "require('node:fs').writeFileSync('unexpected', 'bad')"],
        },
      ];
    f.installGate(commands);
    await f.merge();
    await f.settle();
    expect(f.current().merge).toEqual({
      state: 'blocked',
      reason: 'gate_failed',
      gate: { name: 'Fail', output: 'outerr' },
      failure_class: 'code',
    });
    expect(existsSync(path.join(clone.path, 'unexpected'))).toBe(false);
    expect(git(f.source, 'show-ref')).toBe(before);
    expect(git(f.source, 'rev-parse', 'HEAD')).toBe(f.base);
    expect(git(f.source, 'status', '--porcelain')).toBe('');
    expect(f.events('session.gate_checked')).toMatchObject([
      {
        payload: {
          commit: target,
          results: [
            { ...commands[0], exit_code: 0, timed_out: false, output: 'passed' },
            { ...commands[1], exit_code: 7, timed_out: false, output: 'outerr' },
          ],
        },
      },
    ]);
  },
);
