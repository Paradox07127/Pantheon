import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { Principal, Session, Workspace } from '@pantheon/domain';
import { sessionPrincipal, type ControlContext } from '../../packages/control/dist/context.js';
import { inPlaceSessionSpec } from '../../packages/control/dist/in-place-session.js';
import { inPlaceSandbox } from '../../packages/control/dist/protection.js';
import { writerTempDirectory } from '../../packages/control/dist/workspace-removal.js';
import { awaitWorkspaceReady } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

const contextOf = (f: Awaited<ReturnType<typeof workbenchFixture>>) =>
  (f.control as unknown as { ctx: ControlContext }).ctx;

/** Everything a write to the folder or its repository would change. */
const folderState = (folder: string) => ({
  entries: readdirSync(folder, { recursive: true }).map(String).sort(),
  refs: git(folder, 'for-each-ref'),
  worktrees: git(folder, 'worktree', 'list', '--porcelain'),
});

const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return error as { code: string; message: string };
  }
  throw new Error('Expected a refusal');
};

const rejection = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    return error as { code: string; message: string };
  }
  throw new Error('Expected a refusal');
};

it('adopts a native session in its own folder without provisioning or writing to it', async () => {
  const f = await workbenchFixture({ adoptable: true });
  const nativeId = randomUUID(),
    folder = realpathSync(f.source);
  f.nativeRecord(nativeId);
  await f.control.traceScan(5000);
  const before = folderState(f.source);
  const session = f.call<Session>('session.adopt', {
    project_id: f.project.id,
    runtime: 'claude',
    native_session_id: nativeId,
  });
  expect(session).toMatchObject({
    state: 'open',
    turn_count: 0,
    native_id: nativeId,
    permission_mode: 'ask',
    title: 'Fix the parser',
  });
  expect(session).not.toHaveProperty('native_state_dir');
  expect(session).not.toHaveProperty('native_title');
  const workspace = f.store.must<Workspace>('workspaces', session.workspace_id!);
  expect(workspace).toMatchObject({ kind: 'in_place', path: folder, source: folder });
  expect(workspace).not.toHaveProperty('provisioning');
  expect(f.store.pending().filter((job) => job.kind === 'workspace.provision')).toEqual([]);
  expect(f.turns(session.id)).toEqual([]);
  expect(f.store.events().find((event) => event.kind === 'session.adopted')?.payload).toEqual({
    runtime: 'claude',
    native_id: nativeId,
    cwd: folder,
  });
  expect(folderState(f.source)).toEqual(before);
});

it('builds a spec for the user folder that holds no session credential', async () => {
  const f = await workbenchFixture({ adoptable: true });
  Object.assign(f.adapter, { generatesTitles: true });
  const roles: string[] = [];
  const ctx = contextOf(f);
  Object.assign(ctx, {
    issueSessionCredential: (_session: string, role: string) => {
      roles.push(role);
      return { token_file: path.join(f.root, 'token'), daemon_url: 'http://127.0.0.1:1' };
    },
  });
  const session = await f.adopt({ title: 'Terminal work', permission_mode: 'auto_edit' });
  expect(session).toMatchObject({ title: 'Terminal work', permission_mode: 'auto_edit' });
  const spec = await inPlaceSessionSpec(ctx, session);
  const folder = realpathSync(f.source);
  expect(spec).toMatchObject({ cwd: folder, role: 'writer', permission_mode: 'auto_edit' });
  expect(spec).not.toHaveProperty('auto_title');
  expect(spec.native_state_dir).toBeUndefined();
  expect(spec.native_title).toBeUndefined();
  expect(spec.control_instructions ?? '').toBe('');
  expect(spec.sandbox?.writable_roots).toContain(folder);
  expect(roles).toEqual([]);
  const principal = (role: Principal['role']): Principal => ({
    id: `session:${session.id}`,
    role,
    session_id: session.id,
    project_id: f.project.id,
    expires_at: f.store.now() + 60_000,
  });
  expect(refusal(() => sessionPrincipal(ctx, principal('planner'))).code).toBe('permission_denied');
});

it('lets an in-place session write its project root but not repository settings, Claude state or worktrees', async () => {
  const f = await workbenchFixture();
  const worktree = f.store.must<Workspace>('workspaces', (await f.create()).workspace_id!);
  await awaitWorkspaceReady(f.control, worktree.id);
  const tempDir = path.join(realpathSync(f.root), 'temp'),
    folder = realpathSync(f.source);
  mkdirSync(tempDir);
  const sandbox = await inPlaceSandbox({
    ...f.protectionPaths,
    projectRoot: folder,
    tempDir,
    otherWorkspaces: [worktree.path],
  });
  expect(sandbox.writable_roots).toEqual([folder, tempDir]);
  const denied = (target: string) =>
    sandbox.protected_entries.find((entry) => entry.path === target)?.deny;
  expect(denied(path.join(folder, '.git/config'))).toBe('write');
  expect(denied(path.join(folder, '.git/worktrees'))).toBe('write');
  expect(denied(path.join(f.protectionPaths.home, '.claude'))).toBe('write');
  expect(denied(worktree.path)).toBe('write');
  expect(denied(folder)).toBeUndefined();
});

it('refuses an in-place turn after the session replaced its temporary folder or project root with a symlink', async () => {
  const f = await workbenchFixture({ adoptable: true });
  const ctx = contextOf(f);
  Object.assign(ctx, {
    issueSessionCredential: () => ({
      token_file: path.join(f.root, 'token'),
      daemon_url: 'http://127.0.0.1:1',
    }),
  });
  const session = await f.adopt();
  const elsewhere = path.join(realpathSync(f.root), 'elsewhere');
  mkdirSync(elsewhere);
  const temporary = writerTempDirectory(session.workspace_id!);
  rmSync(temporary, { recursive: true, force: true });
  symlinkSync(elsewhere, temporary);
  try {
    expect((await rejection(() => inPlaceSessionSpec(ctx, session))).code).toBe(
      'sandbox_path_replaced',
    );
  } finally {
    rmSync(temporary, { force: true });
  }

  const folder = realpathSync(f.source),
    tempDir = path.join(realpathSync(f.root), 'temp'),
    linkedParent = path.join(realpathSync(f.root), 'linked-parent');
  mkdirSync(tempDir);
  symlinkSync(path.dirname(folder), linkedParent);
  const sandbox = (projectRoot: string) => () =>
    inPlaceSandbox({ ...f.protectionPaths, projectRoot, tempDir, otherWorkspaces: [] });
  expect((await rejection(sandbox(path.join(linkedParent, path.basename(folder))))).code).toBe(
    'sandbox_path_replaced',
  );
  const linkedRoot = path.join(realpathSync(f.root), 'linked-root');
  symlinkSync(folder, linkedRoot);
  expect((await rejection(sandbox(linkedRoot))).code).toBe('sandbox_path_replaced');
});
