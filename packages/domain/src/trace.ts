export interface TraceSpan {
  id: string;
  parent: string | null;
  turn: string;
  kind: 'turn' | 'llm' | 'tool' | 'subagent' | 'compact';
  name: string;
  start: number | null;
  end: number | null;
  status: 'ok' | 'error' | 'running' | 'unknown';
  timing: 'native' | 'daemon';
  duration_ms?: number;
  native_interval?: boolean;
  native_history_before?: string;
  tokens?: { input: number; output: number; cache_read?: number };
  input_summary?: string;
  retry_count?: number;
  exit_code?: number;
  cost_usd?: number;
  context_tokens?: number;
  context_window?: number;
  gate_state?: 'passed' | 'failed' | 'none';
  files?: string[];
  commit?: { sha: string; via: 'merge' | 'bash_output' };
}
export interface TraceLane {
  key: string;
  source: 'pantheon' | 'external';
  runtime: 'claude' | 'codex';
  session_id?: string;
  native_id: string;
  title: string;
  cwd: string;
  branch?: string;
}
export interface TraceMeta {
  runtime: 'claude' | 'codex';
  native_id: string;
  cwd: string;
  version?: string;
  parent_native_id?: string;
  parent_tool_use_id?: string;
}

export type TraceTimeKind =
  | 'queue'
  | 'approval'
  | 'delivery'
  | 'tool'
  | 'llm'
  | 'subagent'
  | 'compact'
  | 'parallel'
  | 'unknown';

export interface TraceTimeEvidence {
  lane_key: string;
  turn_id?: string;
  id: string;
  span_id?: string;
  operation?: string;
  at: number;
  source: 'daemon' | 'native' | 'runtime_reported';
}

export interface TraceTimeSlice {
  kind: TraceTimeKind;
  ms: number;
  evidence: TraceTimeEvidence[];
  concurrent?: { kinds: TraceTimeKind[]; ms: number }[];
}

export interface TraceTimeAllocation {
  from: number;
  to: number;
  wall_ms: number;
  wall: TraceTimeSlice[];
  work_ms: number;
  work: TraceTimeSlice[];
  turns: number;
  operations: number;
  untimed_operations: number;
  unplaced_operations: number;
  gate_ms: number;
  gates: number;
  live: boolean;
  partial: boolean;
  native: 'included' | 'indexing' | 'unavailable';
  by_lane?: Record<string, Omit<TraceTimeAllocation, 'by_lane'>>;
}

export type RuntimeFindingKind =
  | 'turn_queue'
  | 'turn_prepare'
  | 'approval'
  | 'permission_delivery'
  | 'gate'
  | 'slow_tool'
  | 'tool_failure'
  | 'turn_failure'
  | 'context_compaction'
  | 'background_task';

export interface RuntimeFinding {
  id: string;
  kind: RuntimeFindingKind;
  layer: 'harness' | 'human' | 'tool' | 'runtime';
  source: 'daemon' | 'native' | 'runtime_reported';
  at: number;
  lane_key?: string;
  turn_id?: string;
  task_id?: string;
  duration_ms?: number;
  ongoing?: boolean;
  tool_category?: 'shell' | 'poll' | 'agent' | 'edit' | 'read' | 'other';
  error?: string;
  parent_span_id?: string;
  parent_inferred?: boolean;
  started_at?: number;
  evidence_ids: string[];
  evidence?: {
    source: RuntimeFinding['source'];
    at: number;
    id: string;
    duration_ms?: number;
  }[];
}

export interface RuntimeDiagnostics {
  from: number;
  to: number;
  slow_tool_ms?: number;
  events_read: number;
  tools_timed: number;
  tools_untimed: number;
  partial: boolean;
  native: 'included' | 'indexing' | 'unavailable';
  coverage?: {
    daemon_events: number;
    native_lanes: number;
    paired_approvals: number;
    compactions: number;
  };
  findings: RuntimeFinding[];
}

export interface RuntimeReview {
  from: number;
  to: number;
  evidence_hash: string;
  created_at: number;
  report?: RuntimeReviewReport;
  memory_id?: string;
  verification?: {
    outcome: 'improved' | 'unchanged' | 'regressed';
    baseline: number;
    trial: number;
    evidence: string;
    recorded_at: number;
  };
}

interface RuntimeReviewReport {
  summary: string;
  finding_ids: string[];
  evidence_ids?: string[];
  change: string;
  baseline: string;
  metric: string;
  rollback: string;
  disposition: 'experiment' | 'measure' | 'none';
  recorded_at: number;
}

export interface RuntimeReviewHistory {
  session_id: string;
  runtime: string;
  from: number;
  to: number;
  created_at: number;
  state: 'running' | 'ready' | 'failed' | 'waiting';
  report?: RuntimeReviewReport;
  memory_id?: string;
  verification?: RuntimeReview['verification'];
}
