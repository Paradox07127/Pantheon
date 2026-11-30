import type { ProjectRoutines } from '@pantheon/protocol';
import { useProjectQuery } from './project-read';

export type { ProjectRoutines };
export type Routine = ProjectRoutines['routines'][number];

export type RoutineInput = Pick<
  Routine,
  'name' | 'prompt' | 'active_hours' | 'enabled' | 'precheck'
> & {
  id?: string;
} & ({ every_minutes: number } | { at: string });

const isRoutines = (value: unknown): boolean =>
  Array.isArray((value as Partial<ProjectRoutines> | null)?.routines);

const ROUTINE_KINDS: ReadonlySet<string> = new Set([
  'routine.saved',
  'routine.removed',
  'routine.ran',
  'project.resident_set',
  'workflow.policy_changed',
  'turn.completed',
  'turn.failed',
  'turn.cancelled',
  'session.closed',
  'session.discarded',
  'session.deleted',
]);

export function useProjectRoutines(projectId: string | null) {
  return useProjectQuery<ProjectRoutines>('project.routines', projectId, isRoutines, undefined, {
    kinds: ROUTINE_KINDS,
  });
}
