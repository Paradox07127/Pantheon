import { existsSync, lstatSync, realpathSync, rmdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Session, Workspace } from '@pantheon/domain';
import { realTarget } from '@pantheon/adapters';
import { managedRootOf, type ControlContext } from './context.js';
import { deleteCheckpoints } from './checkpoint.js';
import { runGit } from './git.js';
import { deleteSyncRefs, removeRemoteWorkspace } from './remote-workspace.js';
import { onWslAutomount } from './wsl-mount.js';

export function writerTempDirectory(workspaceId: string): string {
  return path.join(realpathSync(os.tmpdir()), `pantheon-${workspaceId.slice(0, 12)}`);
}

const removals = new WeakMap<ControlContext, Map<string, Promise<void>>>();

export function removeWorkspace(
  ctx: ControlContext,
  workspaceId: string,
  jobId: string,
): Promise<void> {
  let running = removals.get(ctx);
  if (!running) removals.set(ctx, (running = new Map()));
  const current = running.get(workspaceId);
  if (current) return current;
  const removal = removeOnce(ctx, workspaceId, jobId).finally(() => running.delete(workspaceId));
  running.set(workspaceId, removal);
  return removal;
}

async function removeOnce(ctx: ControlContext, workspaceId: string, jobId: string): Promise<void> {
  const workspace = ctx.store.must<Workspace>('workspaces', workspaceId);
  const skip = () => ctx.store.transaction(() => ctx.store.mark(jobId, 'done'));
  if (workspace.kind !== 'linked_worktree') return skip();
  if (['queued', 'running'].includes(workspace.provisioning?.state ?? '')) return;
  if (workspace.removed_at !== undefined) return skip();
  if (workspace.owner !== 'none') return skip();
  let target: string;
  try {
    target = realTarget(workspace.path);
  } catch {
    return skip();
  }
  const root = managedRootOf(ctx, target);
  if (root === undefined || target === root) return skip();
  const merged = ctx.store
    .list<Session>('sessions')
    .find((session) => session.workspace_id === workspace.id && session.outcome === 'merged');
  if (merged && existsSync(workspace.path)) {
    const landed = ctx.store
      .kindEvents(workspace.project_id, ['session.merged'])
      .findLast((event) => event.aggregate_id === merged.id)?.payload as
      { to_sha?: string } | undefined;
    const head = await runGit(
      workspace.path,
      ['rev-parse', '--verify', 'HEAD^{commit}'],
      undefined,
      true,
    );
    if (head.exit_code !== 0 || head.stdout.toString().trim() !== landed?.to_sha) return skip();
  }
  if (onWslAutomount(workspace.source!))
    await runGit(workspace.source!, ['worktree', 'unlock', workspace.path], undefined, true);
  await runGit(
    workspace.source!,
    ['worktree', 'remove', ...(merged ? [] : ['--force']), workspace.path],
    undefined,
    true,
  );
  const identity = workspace.provisioning?.directory_identity;
  if (identity && ['failed', 'cancelled'].includes(workspace.provisioning!.state))
    try {
      const stat = lstatSync(workspace.path);
      if (stat.isDirectory() && stat.dev === identity.dev && stat.ino === identity.ino)
        rmdirSync(workspace.path);
    } catch {}
  if (existsSync(workspace.path)) return skip();
  await deleteCheckpoints(workspace);
  rmSync(writerTempDirectory(workspace.id), { recursive: true, force: true });
  ctx.failpoint('after_workspace_delete');
  await deleteSyncRefs(ctx, workspace);
  ctx.store.transaction(() => {
    const latest = ctx.store.must<Workspace>('workspaces', workspaceId);
    const next = ctx.store.update<Workspace>(
      'workspaces',
      { ...latest, removed_at: ctx.store.now() },
      latest.revision,
    );
    ctx.store.event('workspace.removed', next, workspace.project_id, {});
    removeRemoteWorkspace(ctx, latest);
    ctx.store.mark(jobId, 'done');
  });
}
