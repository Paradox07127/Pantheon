import type { ProjectResident } from '@pantheon/protocol';
import { useProjectQuery } from './project-read';

export type { ProjectResident };

const isResident = (value: unknown): boolean => {
  const view = value as Partial<ProjectResident> | null;
  return (
    !!view &&
    (view.session_id === null || typeof view.session_id === 'string') &&
    typeof view.turns?.pantheon === 'number' &&
    typeof view.turns.user === 'number' &&
    Array.isArray(view.wakes)
  );
};

const RESIDENT_KINDS: ReadonlySet<string> = new Set([
  'project.resident_set',
  'resident.woken',
  'resident.wake_skipped',
  'session.closed',
  'session.discarded',
  'session.deleted',
  'workflow.policy_changed',
  'project.resident_instructions_set',
  'turn.running',
  'turn.completed',
  'turn.failed',
  'turn.cancelled',
]);

export function useProjectResident(projectId: string | null) {
  return useProjectQuery<ProjectResident>('project.resident', projectId, isResident, undefined, {
    kinds: RESIDENT_KINDS,
  });
}
