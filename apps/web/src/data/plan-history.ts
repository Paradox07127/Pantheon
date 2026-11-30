import type { ProjectLandingsRead, ProjectPlanHistory } from '@pantheon/protocol';
import { useProjectQuery } from './project-read';

export type { ProjectLandingsRead, ProjectPlanHistory };

const isHistory = (value: unknown): boolean =>
  !!value && Array.isArray((value as ProjectPlanHistory).revisions);
const isLandings = (value: unknown): boolean =>
  !!value && Array.isArray((value as ProjectLandingsRead).landings);

const PLAN_KINDS: ReadonlySet<string> = new Set(['project.plan_updated', 'project.plan_accepted']);

const LANDING_KINDS: ReadonlySet<string> = new Set([
  'session.merged',
  'session.merge_blocked',
  'session.merge_cancelled',
  'session.merge_dropped',
  'workspace.removed',
]);

export const usePlanHistory = (projectId: string | null) =>
  useProjectQuery<ProjectPlanHistory>('project.plan.history', projectId, isHistory, undefined, {
    kinds: PLAN_KINDS,
  });

export const useLandingRecords = (projectId: string | null) =>
  useProjectQuery<ProjectLandingsRead>('project.landings.read', projectId, isLandings, undefined, {
    kinds: LANDING_KINDS,
  });
