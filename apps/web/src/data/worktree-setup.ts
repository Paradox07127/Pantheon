import type { Project } from '@pantheon/domain';
import { useEffect } from 'react';
import type { StaleWorkspaces } from '@pantheon/protocol';
import { runCommand } from './commands';
import { useProjectQuery } from './project-read';

export type WorktreeSetup = NonNullable<Project['worktree']>;
export type { StaleWorkspaces };

const STALE_SIZE_RETRY_MS = 2000;

export const worktreeRequest = (
  project: Pick<Project, 'id' | 'revision'>,
  worktree: WorktreeSetup,
) => ({
  type: 'project.worktree.set' as const,
  input: {
    project_id: project.id,
    copy_paths: worktree.copy_paths,
    ...(worktree.command ? { command: worktree.command } : {}),
  },
  expected_revision: project.revision,
});

export function setWorktree(project: Pick<Project, 'id' | 'revision'>, worktree: WorktreeSetup) {
  const request = worktreeRequest(project, worktree);
  return runCommand(request.type, request.input, request.expected_revision);
}

export const pruneStale = (projectId: string) =>
  runCommand('workspace.prune_stale', { project_id: projectId }, null);

const validStale = (value: unknown) =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as StaleWorkspaces).count === 'number';

export function useStaleWorkspaces(projectId: string) {
  const stale = useProjectQuery<StaleWorkspaces>('workspace.stale', projectId, validStale);
  const measuring =
    stale.read !== null &&
    (stale.read.size_bytes === undefined || (stale.read.worktree_disk?.unmeasured ?? 0) > 0);
  const { reload, read } = stale;
  useEffect(() => {
    if (!measuring) return;
    const timer = setTimeout(reload, STALE_SIZE_RETRY_MS);
    return () => clearTimeout(timer);
  }, [measuring, read, reload]);
  return stale;
}

export type CopyPathProblem = 'empty' | 'duplicate' | 'absolute' | 'parent';

export function copyPathProblem(
  entry: string,
  existing: readonly string[],
): CopyPathProblem | null {
  if (!entry) return 'empty';
  if (/^([\\/]|[A-Za-z]:)/.test(entry)) return 'absolute';
  if (entry.split(/[\\/]/).includes('..')) return 'parent';
  if (existing.includes(entry)) return 'duplicate';
  return null;
}

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

export function sizeText(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 ? value : Number(value.toFixed(1))} ${UNITS[unit]}`;
}
