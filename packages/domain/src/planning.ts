import type { Entity } from './index.js';
export type GateFailureClass = 'environment' | 'code';
export interface EnvironmentCheck extends Entity {
  project_id: string;
  root: string;
  workspace_id?: string;
  commit?: string;
  cause:
    | { kind: 'user' }
    | { kind: 'baseline'; baseline_id: string; attempt: 1 | 2 }
    | { kind: 'signal'; issue_id: string };
  state: 'running' | 'passed' | 'failed' | 'inconclusive';
  reason_code?:
    'setup_failed' | 'checks_failed' | 'checks_environment' | 'check_error' | 'daemon_restart';
  commands: {
    name: string;
    argv: string[];
    exit_code: number;
    duration_ms: number;
    output_tail: string;
    failure_class?: GateFailureClass;
  }[];
  started_at: number;
  finished_at?: number;
}
export interface BaselineTag {
  baseline_id: string;
}
export interface BaselineFolder {
  root: string;
  gate: {
    name: string;
    argv: string[];
    timeout_ms?: number;
    enabled?: boolean;
    skippable?: boolean;
    sources: string[];
  }[];
  setup?: { argv: string[]; sources: string[] };
}
export interface BaselineResult {
  folders: BaselineFolder[];
}
export interface AutoClosedExtension {
  runtime: string;
  kind: 'mcp_server' | 'plugin' | 'skill';
  name: string;
  reason: string;
  baseline_id: string;
  restored?: true;
}
export interface ChecklistItem {
  line: number;
  done: boolean;
  text: string;
  section?: string;
  hash: string;
}
export interface CodeDependencies {
  packages: { dir: string; name: string; depends_on: string[] }[];
  modules: { from: string; to: string; imports: number; sample: string }[];
  languages: string[];
  not_measured: { language: string; files: number }[];
  external_imports: number;
}
export interface FolderFacts {
  root: string;
  git: boolean;
  branch?: string;
  head?: string;
  dirty_files?: number;
  ahead?: number;
  behind?: number;
  last_commit_at?: number;
  commits_per_day: { date: string; count: number }[];
  hotspots: { path: string; commits: number }[];
  recent_commits: { sha: string; subject: string; at: number }[];
  file_types: { ext: string; count: number }[];
  directories: { path: string; files: number }[];
  manifests: { path: string; scripts: Record<string, string>; dependencies: string[] }[];
  agent_instructions: { path: string; lines: number }[];
  docs: { path: string; headings: string[]; modified_at: number }[];
  checklists: { path: string; modified_at: number; items: ChecklistItem[] }[];
  tests: { files: number; configs: string[] };
  ci: { path: string; commands: string[] }[];
  truncated: string[];
  code_deps?: CodeDependencies;
}
export interface ProjectFacts {
  collected_at: number;
  folders: FolderFacts[];
}
export interface BaselineFacts extends Entity {
  project_id: string;
  collected_at: number;
  facts: ProjectFacts;
}
export interface ProjectBaseline extends Entity {
  project_id: string;
  state: 'running' | 'submitted' | 'confirmed' | 'failed' | 'empty';
  session_id?: string;
  runtime?: string;
  facts_id: string;
  result?: BaselineResult;
  dropped: number;
  reason?: string;
  created_at: number;
  deadline?: number;
  environment?: {
    check_ids: string[];
    fix_requested_at?: number;
    commands: { root: string; name: string; state: 'passed' | 'failed' | 'not_run' }[];
  };
}
