import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Control } from '@pantheon/control';
import { type Project, type Workspace } from '@pantheon/domain';
import { command, type CommandType } from '@pantheon/protocol';
import { ArtifactFiles, Store } from '@pantheon/store';
import { eventually, registerWorkspace, user } from '../helpers.js';

vi.mock('node:fs', async (original) => ({ ...(await original<typeof import('node:fs')>()) }));

const roots: string[] = [];
const controls: Control[] = [];
const stores: Store[] = [];
afterEach(async () => {
  for (const control of controls.splice(0)) await control.shutdown();
  for (const store of stores.splice(0)) store.close();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot() {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pantheon-worktree-')));
  roots.push(root);
  return root;
}

// Never inherit user git configuration, repository redirects or identity.
function plainGit(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Worktree Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Worktree Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function worktreeFixture() {
  const root = tempRoot(),
    source = path.join(root, 'project/source'),
    workspaceRoot = path.join(root, 'managed'),
    state = path.join(root, 'state');
  mkdirSync(source, { recursive: true });
  mkdirSync(workspaceRoot);
  plainGit(source, 'init', '--quiet');
  writeFileSync(path.join(source, 'answer.txt'), 'base\n');
  plainGit(source, 'add', '.');
  plainGit(source, 'commit', '--quiet', '-m', 'Initial answer');

  const protection = await import('../../packages/control/dist/protection.js');
  const assertLocation = protection.assertManagedLocation;
  // Inject temporary prefixes only for this fixture; production has no location bypass.
  vi.spyOn(protection, 'assertManagedLocation').mockImplementation((target) =>
    assertLocation(target, [path.join(root, 'forbidden-temp')]),
  );
  const store = new Store(path.join(state, 'control.sqlite')),
    files = new ArtifactFiles(path.join(state, 'artifacts'));
  stores.push(store);
  const control = new Control(store, files, [], undefined, { workspaceRoot });
  controls.push(control);
  const call = <T>(type: CommandType, input: Record<string, unknown>) =>
    control.execute(user, command(user.id, type, input)) as T;
  const project = await call<Project>('project.open', {
    name: 'Worktree project',
    roots: [source],
  });
  const register = (input: { base_ref?: string } = {}) =>
    registerWorkspace(control, {
      project_id: project.id,
      kind: 'linked_worktree',
      source,
      base_ref: 'HEAD',
      ...input,
    });
  const ctx = (
    control as unknown as {
      ctx: import('../../packages/control/dist/context.js').ControlContext;
    }
  ).ctx;
  return {
    root,
    source,
    workspaceRoot,
    state,
    store,
    files,
    control,
    call,
    project,
    register,
    ctx,
    async cancel(workspace: Workspace) {
      const { cancelProvisioning } = await import('../../packages/control/dist/workspace.js');
      ctx.store.transaction(() => cancelProvisioning(ctx, workspace, 'cancel-provisioning'));
    },
    async ready(workspace: Workspace) {
      const { startWorkspaceProvisioning } =
        await import('../../packages/control/dist/provisioning.js');
      startWorkspaceProvisioning(ctx, workspace.id);
      await eventually(
        () =>
          !['queued', 'running'].includes(
            store.must<Workspace>('workspaces', workspace.id).provisioning!.state,
          ),
      );
      return store.must<Workspace>('workspaces', workspace.id);
    },
  };
}

it('protects control state, original repositories, other workspaces and configuration at real paths', async () => {
  const { protectionList } = await import('../../packages/control/dist/protection.js');
  const root = tempRoot(),
    real = path.join(root, 'real'),
    alias = path.join(root, 'alias');
  mkdirSync(real);
  symlinkSync(real, alias);
  const readWrite = ['data', 'desktop', 'backups'];
  const writeDirectories = [
    'source',
    'source/.git',
    'other',
    'home/.claude',
    'codex-home',
    'worktree/.git/hooks',
    'worktree/.claude',
    'worktree/.codex',
  ];
  const writeFiles = [
    'home/.claude.json',
    ...['.zshrc', '.zprofile', '.zshenv', '.bashrc', '.bash_profile', '.profile'].map(
      (file) => `home/${file}`,
    ),
    'worktree/.git/config',
    'worktree/.mcp.json',
  ];
  for (const name of [...readWrite, ...writeDirectories])
    mkdirSync(path.join(real, name), { recursive: true });
  for (const name of writeFiles) writeFileSync(path.join(real, name), 'fixture\n');
  const input = {
    dataDir: path.join(alias, 'data'),
    desktopUserDataDir: path.join(alias, 'desktop'),
    home: path.join(alias, 'home'),
    codexHome: path.join(alias, 'codex-home'),
    sourceRepo: path.join(alias, 'source'),
    workspacePath: path.join(alias, 'worktree'),
    otherWorkspaces: [path.join(alias, 'other')],
    backupDir: path.join(alias, 'backups'),
  };
  const entries = await protectionList(input);
  expect(entries).toEqual(await protectionList(input));
  expect(entries.map(({ path: target, deny }) => ({ path: target, deny }))).toEqual(
    expect.arrayContaining([
      ...readWrite.map((name) => ({ path: path.join(real, name), deny: 'read_write' })),
      ...[...writeDirectories, ...writeFiles].map((name) => ({
        path: path.join(real, name),
        deny: 'write',
      })),
    ]),
  );
  expect(entries.every((entry) => entry.reason.length > 0)).toBe(true);
  expect(entries.some((entry) => entry.path === path.join(real, 'worktree'))).toBe(false);
});

it('blocks planted fsmonitor and hooks while plain git proves the probes execute', async () => {
  const f = await worktreeFixture(),
    worktree = await f.ready(f.register()),
    marker = path.join(f.root, 'fsmonitor-ran'),
    monitor = path.join(f.root, 'monitor.sh'),
    hookMarker = path.join(f.root, 'hook-ran'),
    hook = path.join(f.source, '.git/hooks/post-checkout');
  writeFileSync(monitor, `#!/bin/sh\nprintf probe > '${marker}'\nprintf 'token\\0'\n`);
  writeFileSync(hook, `#!/bin/sh\nprintf probe > '${hookMarker}'\n`);
  chmodSync(monitor, 0o700);
  chmodSync(hook, 0o700);
  plainGit(worktree.path, 'config', 'core.fsmonitor', monitor);
  plainGit(worktree.path, 'status', '--porcelain');
  expect(existsSync(marker)).toBe(true);
  unlinkSync(marker);
  plainGit(worktree.path, 'checkout', '--detach', 'HEAD');
  expect(existsSync(hookMarker)).toBe(true);
  unlinkSync(hookMarker);
  if (existsSync(marker)) unlinkSync(marker);
  const { runGit } = await import('../../packages/control/dist/git.js');
  // An inherited redirect must not change which repository Pantheon examines.
  vi.stubEnv('GIT_DIR', path.join(f.root, 'nonexistent-git'));
  try {
    expect(
      (await runGit(worktree.path, ['status', '--porcelain'], undefined, true)).exit_code,
    ).toBe(0);
    expect(
      (await runGit(worktree.path, ['checkout', '--detach', 'HEAD'], undefined, true)).exit_code,
    ).toBe(0);
  } finally {
    vi.unstubAllEnvs();
  }
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(hookMarker)).toBe(false);
});

it('refuses workspace roots inside control state through direct paths or symlinks', async () => {
  const f = await worktreeFixture(),
    alias = path.join(f.root, 'state-alias');
  symlinkSync(f.state, alias);
  for (const workspaceRoot of [
    f.state,
    path.join(f.state, 'worktrees'),
    path.join(alias, 'worktrees'),
  ])
    expect(() => new Control(f.store, f.files, [], undefined, { workspaceRoot })).toThrow(
      /data directory/i,
    );
  vi.restoreAllMocks();
  // A temporary root still lets the daemon start; each worktree is refused instead.
  expect(
    () => new Control(f.store, f.files, [], undefined, { workspaceRoot: f.workspaceRoot }),
  ).not.toThrow();
  expect(() => f.register()).toThrow(/temporary/i);
});

it('does not delete newly arrived files when provisioning fails', async () => {
  const f = await worktreeFixture();
  const reserved = f.register();
  writeFileSync(path.join(reserved.path, 'user-work.txt'), 'preserve me');
  const worktree = await f.ready(reserved);
  expect(worktree.provisioning?.state).toBe('failed');
  expect(readFileSync(path.join(worktree.path, 'user-work.txt'), 'utf8')).toBe('preserve me');
});

it('rejects a replaced reservation without changing the replacement directory', async () => {
  const f = await worktreeFixture();
  const worktree = f.register();
  rmSync(worktree.path, { recursive: true });
  const replacement = path.join(f.root, 'replacement');
  mkdirSync(replacement);
  writeFileSync(path.join(replacement, 'sentinel'), 'preserve');
  symlinkSync(replacement, worktree.path);
  const next = await f.ready(worktree);
  expect(next.provisioning?.state).toBe('failed');
  expect(readFileSync(path.join(replacement, 'sentinel'), 'utf8')).toBe('preserve');
  expect(existsSync(path.join(replacement, '.git'))).toBe(false);
});

async function sandboxInput(f: Awaited<ReturnType<typeof worktreeFixture>>) {
  const worktree = await f.ready(f.register());
  return {
    dataDir: path.join(f.root, 'state'),
    desktopUserDataDir: path.join(f.root, 'desktop'),
    home: path.join(f.root, 'home'),
    codexHome: path.join(f.root, 'codex'),
    backupDir: path.join(f.root, 'backup'),
    otherWorkspaces: [],
    sourceRepo: f.source,
    workspacePath: worktree.path,
    worktreeId: path.basename(worktree.path),
    tempDir: path.join(f.root, 'writer-temp'),
  };
}

it('refuses a writable sandbox root that was swapped for a symlink', async () => {
  const f = await worktreeFixture();
  const input = await sandboxInput(f);
  const { worktreeSandbox } = await import('../../packages/control/dist/protection.js');
  const outside = path.join(f.root, 'outside-target');
  mkdirSync(outside);
  mkdirSync(input.tempDir);
  expect(worktreeSandbox(input).writable_roots).toContain(input.tempDir);
  const metadata = path.join(f.source, '.git');
  for (const root of [
    input.tempDir,
    input.workspacePath,
    path.join(metadata, 'objects'),
    path.join(metadata, 'worktrees', input.worktreeId),
  ]) {
    const moved = `${root}-moved`;
    renameSync(root, moved);
    symlinkSync(outside, root);
    try {
      expect(() => worktreeSandbox(input)).toThrow(
        expect.objectContaining({ code: 'sandbox_path_replaced' }),
      );
    } finally {
      unlinkSync(root);
      renameSync(moved, root);
    }
  }
  writeFileSync(path.join(f.root, 'plain-file'), 'not a directory\n');
  expect(() => worktreeSandbox({ ...input, tempDir: path.join(f.root, 'plain-file') })).toThrow(
    expect.objectContaining({ code: 'sandbox_path_replaced' }),
  );
});

it('refuses a worktree session while a worktree file is a hard link to protected repository metadata', async () => {
  const f = await worktreeFixture();
  const input = await sandboxInput(f);
  const { worktreeSandbox } = await import('../../packages/control/dist/protection.js');
  mkdirSync(input.tempDir);
  linkSync(path.join(f.source, '.git/config'), path.join(input.workspacePath, 'alias.txt'));
  expect(() => worktreeSandbox(input)).toThrow(
    expect.objectContaining({ code: 'scope_violation' }),
  );
});
