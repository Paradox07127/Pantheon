import type { BridgeResult, ProjectBranch } from '@pantheon/protocol';
import { readQuery } from './workbench-sessions';

export type { ProjectBranch };

/** GET /v1/project.branches for one project folder, with the checked-out branch moved first. */
export async function readBranches(
  project_id: string,
  root: string | undefined,
): Promise<BridgeResult<ProjectBranch[]>> {
  const result = await readQuery('project.branches', {
    project_id,
    ...(root !== undefined ? { root } : {}),
  });
  if (!result.ok) return result;
  if (!Array.isArray(result.value))
    return {
      ok: false,
      error: { code: 'bad_response', message: 'project.branches result is not a list' },
    };
  const branches = result.value as ProjectBranch[];
  return {
    ok: true,
    value: [...branches.filter((b) => b.checked_out), ...branches.filter((b) => !b.checked_out)],
  };
}
