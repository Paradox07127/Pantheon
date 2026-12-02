import type { Entity, RuntimeChoice } from './index.js';
export interface WorkflowPolicy extends Entity {
  project_id: string;
  policy_version: number;
  gate_on_fail?: 'retry' | 'stop';
  gate_runner?: 'daemon' | 'session';
  max_spawned?: number;
  runtime_parallel?: Record<string, number>;
  task_size?: 'small' | 'medium' | 'large';
  verify_timing?: 'each_session' | 'before_landing';
  kind_routes?: (RuntimeChoice & { kind: string; fallbacks?: RuntimeChoice[] })[];
  main_agent_commands?: boolean;
  main_agent_tools?: ('draw' | 'memory')[];
  project_budget?: {
    input_tokens: number;
    since: number;
    since_sequence?: number;
    history_incomplete?: true;
  };
  overridden?: Exclude<
    keyof WorkflowPolicy,
    | keyof Entity
    | 'project_id'
    | 'policy_version'
    | 'project_budget'
    | 'main_agent_commands'
    | 'main_agent_tools'
    | 'overridden'
  >[];
}
