import * as fs from 'node:fs';
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Principal, Session } from '@pantheon/domain';
import { awaitWorkspaceReady, user } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

vi.mock('node:fs', async (original) => ({ ...(await original<typeof import('node:fs')>()) }));

const denied = expect.objectContaining({ code: 'permission_denied' });

/** A session whose credential reads project files: one that sets up the project, in a worktree. */
const setupSession = (f: Awaited<ReturnType<typeof workbenchFixture>>) =>
  f.call<Promise<Session>>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    input: 'Set up the project',
    purpose: 'project_setup',
  });

function credentialOf(
  f: Awaited<ReturnType<typeof workbenchFixture>>,
  session: Session,
): Principal {
  return {
    id: 'project-setup-credential',
    role: 'planner',
    project_id: f.project.id,
    session_id: session.id,
    expires_at: f.store.now() + 60_000,
  };
}

it('lets a project setup session read only its own worktree, never another session or the project root', async () => {
  const f = await workbenchFixture();
  const own = await setupSession(f);
  const other = await f.create('Draw something else');
  const ownWorkspace = await awaitWorkspaceReady(f.control, own.workspace_id!);
  const otherWorkspace = await awaitWorkspaceReady(f.control, other.workspace_id!);
  writeFileSync(path.join(ownWorkspace.path, 'mine.ts'), 'function mineSymbol() {}');
  writeFileSync(path.join(otherWorkspace.path, 'theirs.ts'), 'function theirsSymbol() {}');
  const reader = credentialOf(f, own);
  expect(() => f.control.filesRead(reader, f.project.id, other.id, 'theirs.ts')).toThrow(denied);
  expect(() => f.control.filesList(reader, f.project.id, other.id, undefined)).toThrow(denied);
  expect(() => f.control.filesList(reader, f.project.id, undefined, undefined)).toThrow(denied);
  expect(() => f.control.symbolsSearch(reader, f.project.id, other.id, 'theirs')).toThrow(denied);
  expect(() => f.control.filesRead(reader, f.project.id, undefined, 'answer.txt')).toThrow(denied);
  expect(f.control.filesRead(reader, f.project.id, own.id, 'mine.ts').text).toContain('mineSymbol');
  expect(f.control.filesRead(user, f.project.id, other.id, 'theirs.ts').text).toContain(
    'theirsSymbol',
  );
});

it('refuses a worktree whose registered folder was replaced by a symlink to another folder', async () => {
  const f = await workbenchFixture();
  const session = await f.create();
  const workspace = await awaitWorkspaceReady(f.control, session.workspace_id!);
  const outside = path.join(f.root, 'outside');
  mkdirSync(outside);
  writeFileSync(path.join(outside, 'secret.txt'), 'outside secret');
  renameSync(workspace.path, `${workspace.path}-moved`);
  symlinkSync(outside, workspace.path);
  expect(() => f.control.filesRead(user, f.project.id, session.id, 'secret.txt')).toThrow(
    expect.objectContaining({ code: 'invalid_state' }),
  );
});

it('refuses a protected file reached by swapping a checked folder for a link while it opens', async () => {
  const f = await workbenchFixture();
  const own = await setupSession(f);
  const workspace = await awaitWorkspaceReady(f.control, own.workspace_id!);
  f.protectionPaths.backupDir = path.join(workspace.path, 'backups');
  mkdirSync(f.protectionPaths.backupDir);
  writeFileSync(path.join(f.protectionPaths.backupDir, 'saved.txt'), 'protected');
  mkdirSync(path.join(workspace.path, 'public'));
  writeFileSync(path.join(workspace.path, 'public', 'saved.txt'), 'public');
  const open = fs.openSync;
  const spy = vi.spyOn(fs, 'openSync').mockImplementation(((
    file: fs.PathLike,
    flags?: fs.OpenMode,
    mode?: fs.Mode,
  ) => {
    if (String(file).endsWith(path.join('public', 'saved.txt'))) {
      spy.mockRestore();
      renameSync(path.join(workspace.path, 'public'), path.join(workspace.path, 'public-moved'));
      symlinkSync(f.protectionPaths.backupDir!, path.join(workspace.path, 'public'));
    }
    return open(file, flags!, mode);
  }) as typeof fs.openSync);
  try {
    expect(() =>
      f.control.filesRead(credentialOf(f, own), f.project.id, own.id, 'public/saved.txt'),
    ).toThrow(denied);
  } finally {
    spy.mockRestore();
  }
});
