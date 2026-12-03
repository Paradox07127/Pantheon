import type { ProjectPlanView } from '@pantheon/protocol';
import { REPOSITORY_KINDS, useProjectQuery } from './project-read';

export type { ProjectPlanView };

const isPlanView = (value: unknown): boolean => {
  const view = value as Partial<ProjectPlanView> | null;
  return (
    !!view && (view.plan === null || typeof view.plan === 'object') && Array.isArray(view.unplanned)
  );
};

const PLAN_KINDS: ReadonlySet<string> = new Set([
  'project.plan_updated',
  'project.plan_accepted',
  'project.milestone_done',
  'project.milestone_required',
  'session.opened',
  'session.closed',
  'session.renamed',
  'session.gate_started',
  'session.gate_checked',
  'session.gate_run_cancelled',
  'session.gate_run_failed',
  'session.turn_stalled',
  'session.merge_started',
  'session.merge_blocked',
  'session.merge_cancelled',
  'session.spawner_notified',
  'turn.queued',
  'turn.running',
  'turn.failed',
  'turn.cancelled',
  'approval.requested',
  'approval.resolved',
  'review.completed',
  'review.failed',
  'review.verdict_recorded',
  'review.finding_recorded',
  'review.finding_resolved',
  ...REPOSITORY_KINDS,
]);

export function useProjectPlan(projectId: string | null) {
  return useProjectQuery<ProjectPlanView>('project.plan', projectId, isPlanView, undefined, {
    kinds: PLAN_KINDS,
  });
}
