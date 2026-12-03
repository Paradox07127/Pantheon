import { rm } from 'node:fs/promises';
import type { MilestoneCheckRun, ProjectPlan, Workspace } from '@pantheon/domain';
import type { ControlContext } from './context.js';
import { gateFailed, gateTemporary, runChecked } from './landing.js';
import {
  checkFailure,
  enabledChecks,
  finishCheck,
  type MilestoneCheckJob,
} from './milestone-gate.js';
import { notifySession } from './session-wake.js';
import { registerWorkspace } from './workspace.js';

type Outcome = Pick<MilestoneCheckRun, 'commit' | 'results' | 'failed' | 'error'>;

export function runMilestoneCheck(ctx: ControlContext, job: MilestoneCheckJob): void {
  const { project_id: projectId, milestone_id: milestoneId, run_id: runId } = job;
  const milestoneOf = () =>
    ctx.store
      .get<ProjectPlan>('project_plans', projectId)
      ?.milestones.find((each) => each.id === milestoneId);
  const cancelled = () => {
    const run = milestoneOf()?.check_run;
    return run?.id !== runId || run.finished_at !== undefined;
  };
  const end = (outcome?: Outcome) =>
    ctx.store.transaction(() => {
      if (ctx.store.get<Workspace>('workspaces', runId))
        ctx.store.enqueue('workspace.remove', { workspace_id: runId, reason: 'milestone_check' });
      if (!outcome || cancelled()) return;
      const milestone = finishCheck(ctx, projectId, milestoneId, outcome, runId);
      const failure = checkFailure(milestone.check_run!);
      if (failure !== undefined)
        notifySession(
          ctx,
          ctx.store.must<ProjectPlan>('project_plans', projectId).session_id,
          `[blocked] [Pantheon] Milestone "${milestone.title}" failed its check: ${failure}.`,
          runId,
        );
    });
  const work: Promise<void> = Promise.resolve()
    .then(async () => {
      if (ctx.closing || cancelled()) return;
      const commands = enabledChecks(milestoneOf()!);
      let workspace = ctx.store.transaction(() =>
        registerWorkspace(
          ctx,
          {
            project_id: projectId,
            kind: 'linked_worktree',
            source: job.source,
            base_ref: job.branch,
            name: 'milestone-check',
            id: runId,
          },
          runId,
          true,
        ),
      );
      while (['queued', 'running'].includes(workspace.provisioning!.state)) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        if (ctx.closing) return;
        if (cancelled()) return end();
        workspace = ctx.store.must<Workspace>('workspaces', runId);
      }
      if (workspace.provisioning!.state !== 'ready')
        return end({ results: [], error: workspace.provisioning!.error ?? 'worktree_failed' });
      const commit = workspace.base_sha!;
      const key = `gate-process:milestone-check:${runId}`;
      const results: MilestoneCheckRun['results'] = [];
      const temporary = await gateTemporary(ctx);
      try {
        for (const command of commands) {
          const run = () =>
            runChecked(
              ctx,
              { projectId, cancelled },
              key,
              command,
              workspace.path,
              commit,
              temporary,
            );
          let result = await run();
          if (result?.failure_class === 'environment') result = await run();
          if (!result) return ctx.closing ? undefined : end();
          results.push(result);
          if (gateFailed(result)) break;
        }
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
      if (ctx.closing) return;
      const failed = results.find(gateFailed)?.name;
      end({ commit, results, ...(failed === undefined ? {} : { failed }) });
    })
    .catch((error: unknown) => {
      if (!ctx.closing)
        end({ results: [], error: error instanceof Error ? error.message : String(error) });
    })
    .finally(() => {
      ctx.completions.delete(work);
      if (!ctx.closing) ctx.changed();
    });
  ctx.completions.add(work);
}
