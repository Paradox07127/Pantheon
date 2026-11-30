import type { ProjectBaseline } from '@pantheon/domain';
import { useProjectQuery } from './project-read';

const isBaseline = (value: unknown): boolean => {
  if (value === null) return true;
  const baseline = value as Partial<ProjectBaseline> | undefined;
  return !!baseline && typeof baseline.state === 'string' && typeof baseline.dropped === 'number';
};

export function useBaselineRead(project_id: string | null) {
  return useProjectQuery<ProjectBaseline>(
    'project.baseline.read',
    project_id,
    isBaseline,
    undefined,
    { events: true },
  );
}
