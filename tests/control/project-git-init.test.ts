import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { FixtureAdapter } from '@pantheon/adapters';
import { Control } from '@pantheon/control';
import type { Project } from '@pantheon/domain';
import { command, type CommandType } from '@pantheon/protocol';
import { ArtifactFiles, Store } from '@pantheon/store';
import { user } from '../helpers.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function setup() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'pantheon-git-init-'))),
    store = new Store(path.join(root, 'state/control.sqlite')),
    control = new Control(
      store,
      new ArtifactFiles(path.join(root, 'state/artifacts')),
      [new FixtureAdapter(100)],
      undefined,
      { workspaceRoot: path.join(root, 'managed'), userConfigDir: path.join(root, 'config') },
    );
  cleanups.push(async () => {
    await control.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const call = <T>(type: CommandType, input: Record<string, unknown>) =>
    control.execute(user, command(user.id, type, input, null)) as T;
  return { root, control, store, call };
}

it('makes a plain project folder a git repository whose first commit holds its files', async () => {
  const f = setup(),
    folder = path.join(f.root, 'notes'),
    empty = path.join(f.root, 'empty');
  mkdirSync(path.join(folder, 'drafts'), { recursive: true });
  mkdirSync(empty);
  writeFileSync(path.join(folder, 'notes.txt'), 'plain notes\n');
  writeFileSync(path.join(folder, 'drafts/plan.md'), '# Plan\n');
  const project = await f.call<Project>('project.open', {
    name: 'Notes',
    roots: [folder, empty],
  });
  for (const root of project.roots) {
    expect(git(root, 'rev-parse', '--show-toplevel')).toBe(root);
    expect(git(root, 'status', '--porcelain')).toBe('');
  }
  expect(git(project.roots[0]!, 'ls-files').split('\n').sort()).toEqual([
    'drafts/plan.md',
    'notes.txt',
  ]);
  expect(git(project.roots[1]!, 'rev-list', '--count', 'HEAD')).toBe('1');
});

it('refuses a folder whose files another repository tracks and gives an untracked folder its own repository', async () => {
  const f = setup(),
    outer = path.join(f.root, 'outer'),
    tracked = path.join(outer, 'tracked'),
    ignored = path.join(outer, 'ignored');
  mkdirSync(tracked, { recursive: true });
  mkdirSync(ignored);
  writeFileSync(path.join(tracked, 'kept.txt'), 'kept\n');
  writeFileSync(path.join(outer, '.gitignore'), 'ignored/\n');
  git(outer, 'init', '--quiet');
  git(outer, 'add', '--all');
  git(outer, '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Outer files');
  await expect(f.call('project.open', { name: 'Tracked', roots: [tracked] })).rejects.toThrowError(
    expect.objectContaining({
      code: 'invalid_project',
      message: expect.stringContaining('add that repository as the project folder'),
    }),
  );
  expect(git(tracked, 'rev-parse', '--show-toplevel')).toBe(outer);
  const project = await f.call<Project>('project.open', { name: 'Ignored', roots: [ignored] });
  expect(git(project.roots[0]!, 'rev-parse', '--show-toplevel')).toBe(ignored);
  expect(git(outer, 'status', '--porcelain')).toBe('');
});
