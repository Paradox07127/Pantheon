import { useRef } from 'react';
import { create } from 'zustand';
import type {
  BoardSnapshot,
  BridgeResult,
  ProjectDefaultsRead,
  ProjectSettingKey,
  ProjectSettingOverview,
  ProjectSettingValues,
} from '@pantheon/protocol';
import { useBoard } from './board';
import { runCommand } from './commands';
import type { WorkflowPolicy } from './workflow-policy';
import { readQuery, useQuery, type QueryState } from './workbench-sessions';

type Project = BoardSnapshot['projects'][number];
export type { ProjectDefaultsRead, ProjectSettingKey };
export type PolicySettings = ProjectSettingValues['workflow_policy'];
type SettingOverview<K extends ProjectSettingKey> = Extract<ProjectSettingOverview, { key: K }>;

const useDefaultsWrites = create<{ count: number }>(() => ({ count: 0 }));

export const noteSettingWrite = () => useDefaultsWrites.setState((s) => ({ count: s.count + 1 }));

const acceptDefaults = (value: unknown): ProjectDefaultsRead | null => {
  const read = value as Partial<ProjectDefaultsRead> | null;
  return read &&
    Array.isArray(read.settings) &&
    Array.isArray(read.projects) &&
    Array.isArray(read.permission_rules)
    ? (read as ProjectDefaultsRead)
    : null;
};

export function useProjectDefaults(): QueryState<ProjectDefaultsRead> {
  const changed = useBoard((s) => s.changed);
  const writes = useDefaultsWrites((s) => s.count);
  return useQuery('project.defaults', 'all', () => ({}), acceptDefaults, changed + writes);
}

export function useLastProjectDefaults(): ProjectDefaultsRead | null {
  const { data } = useProjectDefaults();
  const last = useRef<ProjectDefaultsRead | null>(null);
  if (data !== null) last.current = data;
  return last.current;
}

export const settingOf = <K extends ProjectSettingKey>(
  read: ProjectDefaultsRead | null,
  key: K,
): SettingOverview<K> | undefined =>
  read?.settings.find((s) => s.key === key) as SettingOverview<K> | undefined;

async function send(
  type: Parameters<typeof runCommand>[0],
  input: Record<string, unknown>,
  expected: number | null,
) {
  const result = await runCommand(type, input, expected);
  noteSettingWrite();
  return result;
}

export const setGlobal = <K extends ProjectSettingKey>(key: K, value: ProjectSettingValues[K]) =>
  send('project.defaults.set', { key, value }, null);

export const clearGlobal = (key: ProjectSettingKey) =>
  send('project.defaults.clear', { key }, null);

export async function clearOverride(
  project: Pick<Project, 'id' | 'revision'>,
  key: ProjectSettingKey,
  param?: keyof PolicySettings,
): Promise<BridgeResult<unknown>> {
  if (key !== 'workflow_policy')
    return send('project.override.clear', { project_id: project.id, key }, project.revision);
  const policy = await readQuery('workflow.policy', { project_id: project.id });
  if (!policy.ok) return policy;
  const { policy_version, revision } = policy.value as WorkflowPolicy;
  return send(
    'project.override.clear',
    { project_id: project.id, key, ...(param && { param }) },
    policy_version === 0 ? null : revision,
  );
}

export const addGlobalRule = (rule: string) => send('permission.globalRule.add', { rule }, null);
export const removeGlobalRule = (rule: string) =>
  send('permission.globalRule.remove', { rule }, null);

export const effectiveSessionDefaults = (
  project: Pick<Project, 'session_defaults'> | undefined,
  read: ProjectDefaultsRead | null,
): Project['session_defaults'] =>
  project?.session_defaults ?? settingOf(read, 'session_defaults')?.global;
