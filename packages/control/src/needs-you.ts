import {
  requireThat,
  type NeedsYouItem,
  type Principal,
  type Project,
  type Session,
} from '@pantheon/domain';
import type { ControlContext } from './context.js';
import { pendingApprovalItems, settledApprovalItems } from './needs-you-approvals.js';
import type { NeedsYouDraft, NeedsYouScope } from './needs-you-item.js';
import { sessionItems } from './needs-you-sessions.js';
import { settingProposalItems } from './needs-you-settings.js';
import { projectBudgetItems } from './needs-you-workflow.js';

// Kept until workbench-session.ts and folder-changes.ts import latestEvent from needs-you-item.js.
export { latestEvent } from './needs-you-item.js';

export function needsYou(
  ctx: ControlContext,
  principal: Principal,
  projectId?: string,
): { items: NeedsYouItem[] } {
  requireThat(
    (principal.role === 'user' || principal.role === 'planner' || principal.role === 'personal') &&
      (!principal.expires_at || principal.expires_at > ctx.store.now()),
    'permission_denied',
    'User, planner or personal principal required',
  );
  if (principal.role === 'planner') {
    projectId ??= principal.project_id;
    requireThat(
      projectId && projectId === principal.project_id,
      'permission_denied',
      'Project principal required',
    );
  }
  const items: NeedsYouDraft[] = [];
  const removed = new Set(
    ctx.store
      .list<Project>('projects')
      .filter((project) => project.removed_at !== undefined)
      .map((project) => project.id),
  );
  const listedProject = (id: string) => !removed.has(id) && (!projectId || id === projectId);
  const scope: NeedsYouScope = { principal, projectId, removed, listedProject };
  items.push(...pendingApprovalItems(ctx, scope));
  if (principal.role === 'user' || principal.role === 'personal') {
    items.push(...settledApprovalItems(ctx, scope));
    const sessions = ctx.store
      .list<Session>('sessions')
      .filter(
        (s) =>
          !s.archived_at &&
          !s.outcome &&
          !removed.has(s.project_id) &&
          (!projectId || s.project_id === projectId),
      );
    items.push(
      ...sessionItems(ctx, scope, sessions),
      ...projectBudgetItems(ctx, scope),
      ...settingProposalItems(ctx, scope),
    );
  }
  // Tool input can hold secrets, and a rule or a background command can be a whole command line.
  const shown =
    principal.role === 'personal'
      ? items.map(({ binding, background, ...item }) => {
          if (item.setting?.command === 'project.gate.set') {
            const { before: _before, after: _after, ...setting } = item.setting;
            return { ...item, setting };
          }
          if (!binding) return item;
          const { input_summary, rule, ...kept } = binding;
          return { ...item, binding: kept };
        })
      : items;
  // The longest waiting first.
  return {
    items: shown.sort(
      (a, b) => a.created_at - b.created_at || a.source.id.localeCompare(b.source.id),
    ),
  };
}
