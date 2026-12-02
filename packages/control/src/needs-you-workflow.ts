import type { Project } from '@pantheon/domain';
import { projectAccess, type ControlContext } from './context.js';
import { projectBudgetUse, workflowPolicy } from './workflow-policy.js';
import { action, type NeedsYouDraft, type NeedsYouScope } from './needs-you-item.js';

export function projectBudgetItems(ctx: ControlContext, scope: NeedsYouScope): NeedsYouDraft[] {
  const { principal, projectId, removed } = scope;
  const items: NeedsYouDraft[] = [];
  for (const project of ctx.store.list<Project>('projects')) {
    if (removed.has(project.id) || (projectId && project.id !== projectId)) continue;
    const use = projectBudgetUse(ctx, project.id);
    if (!use || (use.reached_at === undefined && !use.history_incomplete)) continue;
    const policy = workflowPolicy(ctx, project.id);
    items.push({
      source: {
        table: 'workflow_policies',
        id: project.id,
        revision: policy.revision,
      },
      kind: 'project.over_budget',
      project_id: project.id,
      status: use.history_incomplete ? 'budget_history_incomplete' : 'over_budget',
      created_at: use.reached_at ?? policy.project_budget!.since,
      reason: use.history_incomplete ? 'project_budget_history_incomplete' : 'project_over_budget',
      decision: 'budget',
      primary: 'workflow.policy.set',
      actions: [
        action('workflow.policy.set', () =>
          projectAccess(ctx, principal, project.id, 'workflow.policy.set'),
        ),
      ],
      project_budget: {
        used_input_tokens: use.used_input_tokens,
        input_tokens: use.input_tokens,
        ...(use.history_incomplete && { history_incomplete: true }),
      },
      next_step: use.history_incomplete
        ? 'Some usage history for this budget was pruned before the upgrade. Clear and enable the budget again to resume automatic work with a new accounting period.'
        : `The project used ${use.used_input_tokens} input tokens since its budget was set, against a budget of ${use.input_tokens}; turns the user sends still run, but Pantheon sends no notices to sessions, runs no runtime analysis and writes no recaps or brief summaries until the user raises or clears the project budget.`,
    });
  }
  return items;
}
