export type * from './delivery-inbox.js';
export * from './planning.js';
export * from './workflow.js';
export type * from './review-experiment.js';
export type * from './review-strategy-evidence.js';
export type * from './review-strategy-adoption.js';
export type * from './delivery-coordinator-runtime.js';
import type { GateFailureClass } from './planning.js';
export type * from './change-story.js';
export type * from './trace.js';
import { createHash, randomUUID } from 'node:crypto';
import { canonical } from './canonical.js';
export { canonical };

export const id = (): string => randomUUID();
export const hash = (value: unknown): string =>
  createHash('sha256').update(canonical(value)).digest('hex');
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
export class DomainError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}
export function requireThat(condition: unknown, code: string, message: string): asserts condition {
  if (!condition) throw new DomainError(code, message);
}
export type Role = 'user' | 'planner' | 'writer' | 'reviewer' | 'personal' | 'conductor';
export interface Principal {
  id: string;
  role: Role;
  session_id?: string;
  project_id?: string;
  expires_at?: number;
}
export interface Entity {
  id: string;
  revision: number;
}
export interface PersonalKey extends Entity {
  label: string;
  digest: string;
  created_at: number;
  revoked_at?: number;
}
export type GraphIcon =
  | 'monitor'
  | 'smartphone'
  | 'globe'
  | 'server'
  | 'box'
  | 'database'
  | 'hard-drive'
  | 'list-ordered'
  | 'shield'
  | 'key'
  | 'lock'
  | 'user'
  | 'users'
  | 'bot'
  | 'cpu'
  | 'cloud'
  | 'git-branch'
  | 'file'
  | 'folder'
  | 'terminal'
  | 'mail'
  | 'bell'
  | 'search'
  | 'settings'
  | 'chart-column'
  | 'clock'
  | 'zap'
  | 'package'
  | 'layers'
  | 'message-square'
  | 'credit-card'
  | 'shopping-cart'
  | 'plug'
  | 'webhook'
  | 'calendar'
  | 'map'
  | 'app-window'
  | 'code'
  | 'test-tube'
  | 'rocket';
export type GraphColor = 'blue' | 'teal' | 'orange' | 'violet' | 'gray' | 'green';
export type GraphStatus = 'waiting' | 'running' | 'done' | 'failed' | 'blocked';
export type VisualContent =
  | { kind: 'vega-lite'; spec: Record<string, unknown> }
  | {
      kind: 'kline';
      spec: {
        candles: {
          time: string | number;
          open: number;
          high: number;
          low: number;
          close: number;
          volume?: number;
        }[];
        lines?: { name: string; points: { time: string | number; value: number }[] }[];
      };
    }
  | { kind: 'mermaid'; spec: { source: string } }
  | {
      kind: 'graph';
      spec: {
        nodes: {
          id: string;
          label: string;
          group?: string;
          kind?: 'client' | 'service' | 'store' | 'queue' | 'external' | 'policy';
          sublabel?: string;
          icon?: GraphIcon;
          color?: GraphColor;
          status?: GraphStatus;
          detail?: string[];
          sources?: string[];
        }[];
        edges: {
          from: string;
          to: string;
          label?: string;
          style?: 'main' | 'async' | 'data' | 'return';
        }[];
        groups?: { id: string; label: string; parent?: string }[];
        direction?: 'LR' | 'TB';
        colors?: Partial<Record<GraphColor, string>>;
      };
    }
  | { kind: 'html'; spec: { html: string } }
  | {
      kind: 'timeline';
      spec: {
        subtitle?: string;
        unit?: 'time' | 'ms';
        timezone?: string;
        lanes?: { id: string; label: string }[];
        groups?: { id: string; label: string }[];
        items: {
          id: string;
          label: string;
          detail?: string;
          lane?: string;
          group?: string;
          at: string | number;
          end?: string | number;
          parent?: string;
        }[];
      };
    }
  | {
      kind: 'table';
      spec: {
        columns: { key: string; title: string; type: 'text' | 'number' | 'date' }[];
        rows: Record<string, string | number | null>[];
        sort?: { key: string; direction: 'asc' | 'desc' };
      };
    };
export type Visual = Entity &
  VisualContent & {
    project_id: string;
    session_id: string | null;
    title: string;
    source?: string;
    size?: 'S' | 'M' | 'L';
    error?: { message: string; path: (string | number)[] }[];
    created_at: number;
    updated_at: number;
    pin?: { size: 'S' | 'M' | 'L'; width?: 4 | 6 | 8 | 12; position: number };
  };

export interface ProjectIntro {
  project_id: string;
  summary: string;
  sources: string[];
  features: { title: string; text: string; sources: string[] }[];
  modules: { path: string; role: string; entry?: string; lines: number; commits_30d: number }[];
  architecture?: Extract<VisualContent, { kind: 'graph' }>['spec'];
  body?: string;
  languages: { name: string; lines: number }[];
  weeks: number[];
  heads: { root: string; sha: string }[];
  session_id: string | null;
  written_at: number;
}

export interface ExtensionOverrides {
  disabled_mcp_servers: string[];
  disabled_plugins: string[];
  disabled_skills: string[];
  disable_apps: boolean;
  disable_hooks: boolean;
  enabled_user_mcp_servers?: string[];
  enabled_user_skills?: string[];
  enabled_user_connectors?: string[];
}
export interface ExtensionInventory {
  runtime: string;
  mcp_servers: { name: string; enabled: boolean; plugin?: string; user?: boolean }[];
  plugins: { id: string; enabled: boolean }[];
  skills: {
    id: string;
    name: string;
    enabled: boolean;
    path?: string;
    plugin?: string;
    user?: boolean;
  }[];
  apps: boolean;
  connectors: { name: string; enabled: boolean; title?: string }[];
  connectors_error?: boolean;
  hooks: { event: string; plugin?: string }[];
  hooks_enabled?: boolean;
}
export function closeUserExtensions(
  overrides: ExtensionOverrides,
  listed: {
    mcp_servers: { name: string; user?: boolean }[];
    skills: { id: string; user?: boolean }[];
  },
): ExtensionOverrides {
  const closed = (disabled: string[], user: string[], opened: string[] | undefined) =>
    opened
      ? [...new Set([...disabled, ...user.filter((item) => !opened.includes(item))])]
      : disabled;
  return {
    ...overrides,
    disabled_mcp_servers: closed(
      overrides.disabled_mcp_servers,
      listed.mcp_servers.filter((server) => server.user).map((server) => server.name),
      overrides.enabled_user_mcp_servers,
    ),
    disabled_skills: closed(
      overrides.disabled_skills,
      listed.skills.filter((skill) => skill.user).map((skill) => skill.id),
      overrides.enabled_user_skills,
    ),
  };
}
export type EffortLevel =
  'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
export type PermissionMode = 'ask' | 'auto_edit' | 'plan' | 'auto' | 'full_access';
export interface RuntimeModel {
  id: string;
  label: string;
  description?: string;
  permission_modes: PermissionMode[];
  fast?: true;
  efforts: EffortLevel[];
  default_effort: EffortLevel | null;
  default: boolean;
  resolved?: string;
}
export interface RuntimeChoice {
  runtime: string;
  model?: string;
  effort?: EffortLevel;
}
export interface SessionDefaults extends RuntimeChoice {
  permission_mode: PermissionMode;
  single_model?: boolean;
  writer?: RuntimeChoice;
  reviewer?: RuntimeChoice;
  fallbacks?: Partial<Record<'lead' | 'writer' | 'reviewer', RuntimeChoice>>;
}
export interface Timer extends Entity {
  project_id: string;
  kind: string;
  subject_id: string;
  due_at: number;
  state: 'pending' | 'fired' | 'cancelled';
  fired_at?: number;
  note?: string;
  delivery_id?: string;
}

export type RoutineSchedule = (
  { every_ms: number; at?: never } | { at: string; every_ms?: never }
) & {
  active_hours?: { from: string; to: string };
};

export type Routine = RoutineSchedule & {
  id: string;
  name: string;
  prompt: string;
  enabled: boolean;
  precheck?: { argv: string[]; timeout_ms?: number };
  saved_at: number;
  woken_at?: number;
  bot_id?: string;
};

export type BotCapability =
  'read' | 'channel' | 'dispatch' | 'delivery' | 'land' | 'answer' | 'assign';
export type BotSubscription = 'signals' | 'deliveries' | 'routines';
export interface Bot {
  id: string;
  name: string;
  function?: string;
  instructions?: string;
  capabilities: BotCapability[];
  subscriptions: BotSubscription[];
  wake?: {
    max_turns_per_day: number;
    min_interval_seconds: number;
    quiet_start_utc?: number;
    quiet_end_utc?: number;
  };
  runtime: string;
  model?: string;
  session_id?: string;
  default?: true;
}
export type BotAnswerSource =
  | { kind: 'decision'; memory_id: string }
  | { kind: 'user_message'; session_id: string; quote: string };
export type ChannelSkip = 'wake_limit' | 'budget' | 'not_accepting';
export interface ChannelMessage extends Entity {
  project_id: string;
  author: { kind: 'user' } | { kind: 'bot'; bot_id: string } | { kind: 'system' };
  text: string;
  progress?: true;
  updated_at?: number;
  thread?: { delivery_id: string };
  mentions: string[];
  root_id: string;
  hop: number;
  created_at: number;
  delivered_to: string[];
  woken: string[];
  truncated?: true;
  skipped?: { bot_id: string; reason: ChannelSkip }[];
  told?: true;
}

export interface Project extends Entity {
  name: string;
  resident?: { session_id: string; since: number; instructions?: string };
  bots?: Bot[];
  routines?: Routine[];
  roots: string[];
  permission_rules?: { rule: string; session_id: string; added_at: number }[];
  worktree?: { copy_paths: string[]; command?: { argv: string[]; timeout_ms?: number } };
  extension_overrides?: Record<string, ExtensionOverrides>;
  extension_auto?: import('./planning.js').AutoClosedExtension[];
  gates?: Record<
    string,
    { name: string; argv: string[]; timeout_ms?: number; enabled?: boolean; skippable?: boolean }[]
  >;
  protected_paths?: Record<string, string[]>;
  env?: Record<string, string>;
  session_defaults?: SessionDefaults;
  usage_targets?: unknown;
  auto_merge?: boolean;
  external_events?: unknown;
  removed_at?: number;
  kind?: 'personal';
}
export interface Approval extends Entity {
  project_id: string;
  kind: 'permission';
  session_id?: string;
  turn_id?: string;
  request_id?: string;
  tool_call_id?: string;
  tool?: string;
  command?: string;
  input_hash: string;
  input_summary?: string;
  decider: 'user';
  state: 'pending' | 'approved' | 'rejected' | 'void';
  reason?: 'session_lost' | 'input_replaced';
  created_at: number;
  decided_by?: string;
  resolved_at?: number;
  rule?: string;
  project_rule_supported?: boolean;
  answered_by_rule?: string;
  project_wide?: boolean;
  session_wide?: boolean;
  decision_reason?: string;
  conductor_reason?: string;
  bot_answer?: { bot_id: string; source: BotAnswerSource };
  questions?: ApprovalQuestion[];
  answers?: Record<string, string>;
  delivery_error?: string;
  refused?: { decision: PermissionDecision; reason: string };
}
export interface ApprovalQuestion {
  question: string;
  header: string;
  options: { label: string; description: string }[];
  multiSelect: boolean;
  id?: string;
  other?: boolean;
  secret?: boolean;
  recommended?: string;
}
export function permissionRule(tool: string, input: unknown): string {
  const command =
    tool === 'Bash' && input && typeof input === 'object'
      ? (input as { command?: unknown }).command
      : undefined;
  if (typeof command !== 'string' || !command.trim()) return tool;
  const [first = '', second] = command.trim().split(/\s+/);
  if (/[;&|`\n<>{}*?[~$]/.test(command) || /[=/]/.test(first)) return `Bash(${command.trim()})`;
  return second && !second.startsWith('-') ? `Bash(${first} ${second})` : `Bash(${first})`;
}
export interface NeedsYouItem {
  source: {
    table:
      | 'approvals'
      | 'sessions'
      | 'workflow_policies'
      | 'memory_records'
      | 'setting_change_proposals'
      | 'delivery_attention'
      | 'project_plans';
    id: string;
    revision: number;
  };
  kind:
    | Approval['kind']
    | 'session.reconciling'
    | 'session.failed'
    | 'session.gate_failed'
    | 'session.merge_blocked'
    | 'project.over_budget'
    | 'delivery_attention'
    | 'setting.proposed'
    | 'milestone_accept';
  project_id: string;
  delivery_id?: string;
  delivery_title?: string;
  delivery_attention?:
    | 'watch_blocked'
    | 'delivery_unknown'
    | 'writer_declined'
    | 'writer_unconfirmed'
    | 'review_failed'
    | 'gate_failed'
    | 'landing_blocked'
    | 'ready_to_land'
    | 'landed';
  session_id?: string;
  turn_id?: string;
  request_id?: string;
  status: string;
  created_at: number;
  reason:
    | 'permission_requested'
    | 'permission_voided'
    | 'answer_undelivered'
    | 'reconciliation_required'
    | 'session_failed'
    | 'non_writer_write_detected'
    | 'outside_worktree_write_detected'
    | 'gate_failed'
    | 'merge_blocked'
    | 'merge_stuck'
    | 'workspace_reconciling'
    | 'stop_unconfirmed'
    | 'usage_limit_reached'
    | 'session_turn_stalled'
    | 'background_task_long'
    | 'project_over_budget'
    | 'project_budget_history_incomplete'
    | 'delivery_attention'
    | 'setting_proposed'
    | 'milestone_accept';
  decision: 'question' | 'permission' | 'budget' | 'other';
  primary?: string;
  actions: {
    command: string;
    allowed: boolean;
    disabled_reason?: string;
    decision?: 'approve' | 'reject' | 'keep' | 'revert';
  }[];
  resets_at?: number;
  background?: BackgroundTask;
  project_budget?: { used_input_tokens: number; input_tokens: number; history_incomplete?: true };
  setting?: {
    command: ProposableSettingCommand;
    root?: string;
    runtime?: string;
    before?: Record<string, unknown>;
    after?: Record<string, unknown>;
    reason: string;
  };
  milestone?: { id: string; title: string };
  waited_ms?: number;
  escalated?: true;
  failure_class?: GateFailureClass;
  files?: string[];
  questions?: ApprovalQuestion[];
  binding?: {
    action?: string;
    input_hash?: string;
    input_summary?: string;
    rule?: string;
    project_rule_supported?: boolean;
  };
  next_step?: string;
}
export interface SignalIssue extends Entity {
  project_id: string;
  source: 'gate_repeat' | 'gate_flaky' | 'daemon_error';
  fingerprint: string;
  title: string;
  state: 'open' | 'escalated' | 'resolved';
  count: number;
  first_seen: number;
  last_seen: number;
  opened_at: number | null;
  resolved_at?: number;
  samples: { at: number; text: string }[];
  check_name?: string;
  check_argv?: string[];
  failing_sources?: { source: string; at: number }[];
  recent_errors?: number[];
}
export interface TestCounts {
  passed: number;
  failed: number;
  skipped: number;
}
export interface LandingItem {
  workspace_id: string;
  source: string;
  state: 'landed' | 'no_changes' | 'blocked';
  branch?: string;
  from_sha?: string;
  to_sha?: string;
  rebased_from?: string;
  reason?: string;
  gate_results?: {
    state?: 'passed' | 'failed' | 'skipped';
    reason?: string;
    name: string;
    argv: string[];
    exit_code: number | null;
    duration_ms: number;
    timed_out: boolean;
    output: string;
    tests?: TestCounts;
    carried?: boolean;
    passed_after_code_failure?: true;
    failure_class?: GateFailureClass;
  }[];
}
export interface DeliveryContract {
  version: number;
  criteria: string[];
  focus?: string;
  revised_at: number;
  accepted?: { by: string; at: number };
}
export interface Delivery extends Entity {
  project_id: string;
  root: string;
  branch: string;
  target_branch: string;
  title: string;
  writer: string;
  reviewer: string;
  contract?: DeliveryContract;
  focus?: string;
  created_at: number;
  owner_bot_id?: string;
  taken_over_at?: number;
}
export interface DeliveryDispatch extends Entity {
  watch_id?: string;
  observed_target_sha?: string;
  delivery_id: string;
  project_id: string;
  contract_version: number;
  base_sha: string;
  head_sha: string;
  reviewer: string;
  requested_by: string;
  requested_at: number;
  state:
    'queued' | 'dispatched' | 'acknowledged' | 'completed' | 'cancelled' | 'failed' | 'unknown';
  reason?: string;
  review_id?: string;
  dispatched_at?: number;
  acknowledged_at?: number;
  finished_at?: number;
}
export interface DeliveryWatch extends Entity {
  project_id: string;
  delivery_id: string;
  handoff_id: string;
  session_id: string;
  reviewer: string;
  root: string;
  branch: string;
  target_branch: string;
  contract_version: number;
  armed_source_sha: string;
  armed_target_sha: string;
  requested_by: string;
  armed_at: number;
  expires_at: number;
  state: 'armed' | 'consumed' | 'cancelled' | 'expired' | 'failed';
  observed_head_sha?: string;
  observed_target_sha?: string;
  observed_base_sha?: string;
  observed_at?: number;
  dispatch_id?: string;
  dispatch_state?: DeliveryDispatch['state'];
  review_id?: string;
  finished_at?: number;
  reason?: string;
}
export interface DeliveryHandoff extends Entity {
  delivery_id: string;
  project_id: string;
  session_id: string;
  runtime: string;
  workspace_path: string;
  branch: string;
  contract_version: number;
  expected_head: string;
  expected_target: string;
  review_id?: string;
  requested_by: string;
  requested_at: number;
  state:
    | 'queued'
    | 'assigned'
    | 'sending'
    | 'delivered'
    | 'accepted'
    | 'declined'
    | 'unconfirmed'
    | 'recalled'
    | 'failed'
    | 'unknown';
  turn_id?: string;
  assigned_at?: number;
  sent_at?: number;
  delivered_at?: number;
  reply?: 'accepted' | 'declined';
  reply_at?: number;
  recalled_at?: number;
  reason?: string;
}
export interface Landing extends Entity {
  delivery_id?: string;
  delivery_contract_version?: number;
  source_head_sha?: string;
  delivery_target_sha?: string;
  delivery_review_id?: string;
  queued_at?: number;
  project_id: string;
  root: string;
  branch: string;
  target_branch: string;
  workspace_id: string;
  message?: string;
  squashed_sha?: string;
  allow_gate_change?: boolean;
  bot_id?: string;
  cancel_requested?: boolean;
  state: 'queued' | 'running' | 'landed' | 'no_changes' | 'blocked';
  reason?: string;
  conflicts?: string[];
  conflict_commits?: string[];
  gate_results?: LandingItem['gate_results'];
  landing?: NonNullable<Session['merge']>['landing'];
  from_sha?: string;
  to_sha?: string;
  started_at?: number;
  gate_runs?: number;
  first_gate_passed?: boolean;
  gate_started_at?: number;
  gate_finished_at?: number;
  finished_at?: number;
}
export interface LandingRecord extends Entity {
  project_id: string;
  session_id?: string;
  branch?: string;
  state: LandingItem['state'];
  reason: string | null;
  ended_at: number;
  landed_sha: string | null;
  gate_runs: number;
  first_gate_passed: boolean | null;
  review_rounds: number | null;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  wall_ms: number | null;
}
export interface Workspace extends Entity {
  provisioning?: {
    state: 'queued' | 'running' | 'ready' | 'failed' | 'cancelled' | 'reconciling';
    base_ref: string;
    branch?: string;
    checkpoint?: string;
    directory_identity?: { dev: number; ino: number };
    phase?: string;
    process_identity?: ProcessIdentity;
    error?: string;
    cancel_requested?: boolean;
    started_at?: number;
    finished_at?: number;
    progress?: string;
    output?: string;
    stop?: CancelReceipt;
    command?: { argv: string[]; timeout_ms?: number };
  };
  project_id: string;
  path: string;
  kind: 'linked_worktree' | 'in_place';
  source?: string;
  source_branch?: string;
  base_sha?: string;
  owner: string;
  ownership_epoch: number;
  removed_at?: number;
  remote_cleanup_pending?: true;
}
export interface ContextBreakdown {
  categories: { id: string; tokens: number; kind: 'used' | 'free' | 'buffer' | 'deferred' }[];
  memory_files: { path: string; tokens: number }[];
  mcp_tools: { name: string; server: string; tokens: number; loaded: boolean }[];
  agents: { type: string; source: string; tokens: number }[];
}
export interface Usage {
  input_tokens: number;
  cached_input_tokens?: number;
  cache_write_input_tokens?: number;
  output_tokens: number;
  reasoning_output_tokens?: number;
  model_requests?: number;
  cost_usd?: number;
  cost_source?: CostSource;
  context_tokens?: number;
  context_window?: number;
  context_breakdown?: ContextBreakdown;
  tokens_unreported?: true;
}
export interface SessionComment extends Entity {
  session_id: string;
  path: string;
  line: number;
  side: 'old' | 'new';
  text: string;
  line_text?: string;
  turn_id?: string;
  created_at: number;
  state: 'open' | 'sent' | 'kept';
}

export interface Session extends Entity {
  delivery_coordinator?: { coordinator_id: string; binding_generation: number };
  runtime_review?: import('./trace.js').RuntimeReview;
  memory_observed_signature?: string;
  memory_delivery?: {
    prepared_signature: string;
    prepared_epoch: number;
    context_hash: string;
    turn_id: string;
    delivered_signature?: string;
    delivered_epoch?: number;
  };
  forked_from?: { session_id: string; before_turn_id?: string; before_span_id?: string };
  project_setup?: true;
  conductor?: true;
  ready?: { turn_id: string; command_id: string; bot_id?: string };
  spawned_by?: { session_id: string };
  bot_id?: string;
  owner_bot_id?: string;
  main_agent_command_decisions?: { total: number; consecutive_declines: number };
  contract?: { acceptance?: string[]; owns?: string[]; group?: string };
  native_fork?: { session_id: string; after: string };
  baseline?: import('./planning.js').BaselineTag;
  change_story?: import('./change-story.js').StoryTag;
  range_story?: unknown;
  intro?: true;
  native_state_dir?: string;
  native_title?: string;
  project_id: string;
  runtime: string;
  backend_id?: string;
  requested_model?: string;
  requested_effort?: EffortLevel;
  reported_model?: string;
  profile_version?: number;
  account_ref?: string;
  device_id?: string;
  remote_pull_pending?: boolean;
  remote_pull?: { changed_at: string } & (
    { status: 'not_needed' | 'running' | 'done' } | { status: 'failed'; reason: string }
  );
  native_id?: string;
  adapter_version?: string;
  last_cursor?: string;
  event_namespace?: string;
  process_identity?: ProcessIdentity;
  review_id?: string;
  state: 'open' | 'running' | 'closed' | 'reconciling';
  turn_count: number;
  usage?: Usage;
  stop_pending?: boolean;
  stop_requested?: { reason: string; at: number; by: 'user' | 'agent' };
  workspace_id?: string;
  in_place?: { base_sha?: string };
  worktree_reason?: { holder_session_id: string };
  permission_mode?: PermissionMode;
  enabled_user_connectors?: string[];
  auto_compact_at_tokens?: number;
  fast?: true;
  fast_mode?: { state: 'on' | 'off' | 'cooldown'; reason?: string };
  ultracode?: true;
  allowed_rules?: string[];
  title?: string;
  title_source?: 'user';
  outcome?: 'merged' | 'discarded';
  pull_request?: { number: number; url: string };
  gate_run?: {
    id: string;
    state: 'running' | 'cancelling' | 'cancelled' | 'completed' | 'failed';
    started_at: number;
    finished_at?: number;
    error?: string;
  };
  allowed_gate_files?: Record<string, string>;
  merge?: {
    state: 'running' | 'blocked';
    cancel_requested?: boolean;
    reason?: string;
    conflicts?: string[];
    conflict_commits?: string[];
    gate?: { name: string; output: string; tests?: TestCounts };
    failure_class?: GateFailureClass;
    allow_out_of_scope?: boolean;
    allow_gate_change?: boolean;
    bot_id?: string;
    landing?: {
      stage: 'gated' | 'fast_forwarded';
      candidate: string;
      branch: string;
      from_sha: string;
      gate_argv?: string;
    };
  };
  handoff_before_turn_id?: string;
  queued_handoff?: {
    first_turn_id: string;
    retry_at?: number;
    attempts?: number;
    blocked?: 'delivery_unknown' | 'retry_limit';
  };
  rollback_pending?: { checkpoint: string; turn_id: string; scope?: 'files' | 'both' };
  task?: unknown;
  pinned_at?: string;
  archived_at?: string;
  snoozed_at?: string;
  recap?: SessionRecap;
  status_line?: { text: string; at: number; turn_id: string };
}
export interface SessionRecap {
  headline: string;
  needs_you?: string;
  happened: string;
  turn_id?: string;
  at: number;
  model?: string;
}
export interface AgentMessage extends Entity {
  project_id: string;
  agent_id: string;
  session_id: string;
  text: string;
  urgency: 'normal' | 'high';
  at: number;
  read_at?: number;
  routed_to?: string;
  delivery?: 'feed' | 'notify';
}
export function credentialRole(
  session: Pick<
    Session,
    | 'review_id'
    | 'baseline'
    | 'change_story'
    | 'intro'
    | 'runtime_review'
    | 'conductor'
    | 'project_setup'
  >,
): Role | undefined {
  if (session.review_id) return 'reviewer';
  if (session.conductor) return 'conductor';
  if (
    session.baseline ||
    session.change_story ||
    session.intro ||
    session.project_setup ||
    session.runtime_review
  )
    return 'planner';
}
export interface TurnAttachment {
  id: string;
  name: string;
  mime: string;
  path: string;
  source?: string;
}
export interface TurnSkill {
  name: string;
  path: string;
}
export type PersonalVia = { kind: 'personal'; key_id: string };
export interface SessionTurn extends Entity {
  coordinator_batch_id?: string;
  dispatched_prompt_hash?: string;
  handoff_id?: string;
  project_id: string;
  session_id: string;
  model?: string | null;
  reported_model?: string;
  input: string;
  handoff?: string;
  rolled_back?: boolean;
  native_history_end?: string;
  attachments?: TurnAttachment[];
  skills?: TurnSkill[];
  refs?: ({ kind: 'session'; id: string } | { kind: 'pr' | 'issue'; number: number })[];
  reference_context?: string;
  kind: 'send' | 'steer';
  delivery: 'pending' | 'delivered' | 'queued' | 'failed';
  delivery_reason?: string;
  state: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  app?: { server: string };
  via?: PersonalVia;
  usage?: Usage;
  origin?:
    | 'handoff_offer'
    | 'delivery_inbox'
    | 'agent'
    | 'notice'
    | 'tracker'
    | 'sync'
    | 'baseline'
    | 'lead'
    | 'continuation'
    | 'reflection'
    | 'external'
    | 'compaction';
  read_only?: boolean;
}
export type SessionRole = 'reviewer' | 'baseline' | 'story' | 'user' | 'conductor' | 'spawned';
export interface RoleUsage {
  role: SessionRole;
  sessions: number;
  turns: number;
  tool_calls: number;
  input_tokens: number;
  cached_input_tokens: number | null;
  output_tokens: number;
  turn_ms: number;
  turns_without_usage: number;
}
export interface ReviewFinding {
  id: string;
  review_id: string;
  runtime: string;
  round: number;
  location: string;
  quote: string;
  evidence: string;
  impact: string;
  reproduction?: unknown;
  status: 'open' | 'rejected' | 'stale';
  reason?: 'quote_not_in_artifact' | 'incomplete_finding';
  artifact_error?: 'artifact_unavailable';
  blocking: boolean;
  unlocated?: true;
  resolution?: {
    outcome: 'fixed' | 'intentional' | 'not_worth_it' | 'wrong';
    note?: string;
    resolved_at: number;
    resolved_by: string;
  };
}
export interface Review extends Entity {
  workflow_strategy?: import('./review-strategy-adoption.js').ReviewStrategyUse;
  workflow_experiment?: import('./review-experiment.js').ReviewExperimentExposure;
  delivery_dispatch_id?: string;
  delivery_id?: string;
  delivery_contract_version?: number;
  project_id: string;
  session_id?: string;
  notify_session_id?: string;
  range?: { source: string; from_sha: string; to_sha: string };
  refs?: {
    base: string;
    head: string;
    paths?: string[];
    focus?: string;
    exclude_deleted?: boolean;
  };
  input_hash?: string;
  round: number;
  runtimes: string[];
  fallback?: string[];
  replacements?: { runtime: string; session_id: string; by: string; reason: 'usage_limit' }[];
  state: 'running' | 'completed' | 'failed';
  incomplete?: string;
  findings: ReviewFinding[];
  verdicts?: {
    session_id?: string;
    runtime: string;
    verdict: 'pass' | 'fail';
    summary: string;
    at: number;
  }[];
  session_ids: string[];
  started_at?: number;
  ended_at?: number;
  executions?: {
    runtime: string;
    session_id?: string;
    state: SessionTurn['state'] | 'unknown';
    error?: string;
    error_code?: string;
  }[];
}
export interface ReviewMetrics {
  runtime: string;
  reviews: number;
  reviews_without_findings: number;
  findings: number;
  fixed: number;
  intentional: number;
  not_worth_it: number;
  wrong: number;
  unresolved: number;
  invalid: number;
}
export interface Event {
  sequence: number;
  event_id: string;
  kind: string;
  aggregate_id: string;
  aggregate_revision: number;
  project_id: string;
  causation_id: string;
  created_at: number;
  payload: unknown;
}
export interface Capability {
  status: 'supported' | 'unsupported' | 'unknown';
  evidence: string;
  method?: 'resume' | 'load';
}
export interface CapabilityReport {
  runtime: string;
  version: string;
  checked_at: string;
  capabilities: Record<string, Capability>;
}
export const NATIVE_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'OPENSSL_CONF',
  'GIT_CONFIG_NOSYSTEM',
];
export const INHERITED_ENV_DENYLIST: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'CODEX_API_KEY',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'CLAUDE_SECURESTORAGE_CONFIG_DIR',
  'PANTHEON_*',
  'DYLD_*',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'NODE_OPTIONS',
  'ELECTRON_*',
  'CLAUDECODE',
  'CLAUDE_CODE_*',
  'CLAUDE_AGENT_SDK_*',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
];
export interface ProcessIdentity {
  pid: number;
  start_time_us?: number;
  unique_id?: string;
  launchd_label?: string;
  coalition_id?: string;
}
export interface SessionHandle {
  native_state_dir?: string;
  native_title?: string;
  platform_session_id: string;
  native_session_id: string;
  requested_model?: string;
  requested_effort?: EffortLevel;
  reported_model?: string;
  adapter_version: string;
  device_id: string;
  process_identity?: ProcessIdentity;
  last_cursor?: string;
}
export interface McpServerSpec {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}
export interface RemoteLaunch {
  transport: string[];
  plain_transport?: string[];
  binary: string;
  env?: Record<string, string>;
}
export interface SessionSpec {
  native_fork?: { session_id: string; after: string };
  native_state_dir?: string;
  user_config_dir?: string;
  native_title?: string;
  auto_title?: boolean;
  platform_session_id: string;
  project_id: string;
  runtime: string;
  model?: string;
  effort?: EffortLevel;
  backend?: { id: string; protocol: string; base_url: string; api_key: string };
  profile_version?: number;
  account_ref?: string;
  device_id: string;
  remote?: RemoteLaunch;
  locked_version?: string;
  role: Role;
  workspace?: { id: string; path: string };
  user_session?: true;
  runtime_analysis?: true;
  read_only_shell?: true;
  sandbox?: {
    writable_roots: string[];
    protected_entries: { path: string; deny: 'read_write' | 'write' }[];
  };
  cwd: string;
  project_roots?: { path: string; git: boolean }[];
  control_instructions?: string;
  env_allowlist: readonly string[];
  env?: Record<string, string>;
  skills: string[];
  mcp_servers: McpServerSpec[];
  pantheon_mcp?: {
    command: string;
    args: string[];
    env: Record<string, string>;
    ask_tools?: string[];
  };
  extensions?: { mode: 'inherit'; overrides: ExtensionOverrides } | { mode: 'none' };
  budget: {
    max_turns: number;
    wall_time_ms: number;
  };
  permission_mode?: PermissionMode;
  fast?: true;
  ultracode?: true;
  allowed_rules?: string[];
}
export const PLAN_MODE_INSTRUCTION =
  'Plan mode is on: read and plan only, then call ExitPlanMode with the plan.';
export interface UserTurn {
  confirmation_only?: true;
  turn_id: string;
  input: string;
  compact?: true;
  attachments?: TurnAttachment[];
  skills?: TurnSkill[];
  read_only?: boolean;
}
export interface DeliveryReceipt {
  turn_id: string;
  status: 'delivered' | 'queued' | 'unsupported';
  reason?: string;
}
export interface Receipt {
  ok: boolean;
  reason?: string;
  unknown_request?: boolean;
  refused?: boolean;
}
export interface NativeStatus {
  state: 'idle' | 'running' | 'exited' | 'unknown';
  native_session_id: string;
  process_identity?: ProcessIdentity;
  observed_at: string;
}
export interface StopEvidence {
  method: 'process_group' | 'coalition' | 'none';
  members: ProcessIdentity[];
  exits?: { pid: number; code: number | null; signal: string | null }[];
  live_count?: number;
  reaped?: boolean;
  signals?: { pid: number; signal: string; at: string }[];
}
export interface CancelReceipt {
  stopped: boolean;
  deadline: number;
  finished_at: string;
  evidence: StopEvidence;
  reason?: string;
}
export class SessionStartError extends DomainError {
  constructor(
    message: string,
    public readonly stop: CancelReceipt,
  ) {
    super('session_start_failed', message);
    this.name = 'SessionStartError';
  }
}
export type PermissionDecision = 'allow' | 'allow_session' | 'deny';
export type CostSource = 'provider_reported' | 'estimated' | 'unknown';
export interface BackgroundTask {
  id: string;
  kind: 'shell' | 'agent' | 'other';
  description: string;
  started_at: number;
}
export interface SessionTask {
  id: string;
  session_id: string;
  kind: 'agent' | 'shell' | 'workflow' | 'other';
  tool_call_id?: string;
  parent_task_id?: string;
  depth?: number;
  description: string;
  agent_type?: string;
  background: boolean;
  state: 'running' | 'completed' | 'failed' | 'stopped';
  end_reason?: 'ended_in_background' | 'process_restarted';
  started_at: number;
  ended_at?: number;
  usage?: { tokens: number; tool_uses: number; duration_ms: number };
  last_tool?: string;
  summary?: string;
  output_file?: string;
}
export interface QuotaWindow {
  window: string;
  used_percent: number;
  resets_at?: number;
}
export type AgentEvent = {
  key: string;
  provider_sequence: number;
  turn_id?: string;
  native_type?: string;
  parent_tool_use_id?: string;
  native_payload_ref?: string;
  native?: unknown;
  native_history_before?: string;
} & (
  | {
      kind: 'session.started';
      native_session_id: string;
      requested_model?: string;
      reported_model?: string;
      raw_tool_events?: 'enabled' | 'unavailable_on_resume';
    }
  | {
      kind: 'auth.checked';
      channel: 'subscription';
      method: 'chatgpt' | 'claude.ai';
      plan?: string;
    }
  | { kind: 'extensions.unread'; reason: string }
  | {
      kind: 'extensions.applied';
      mode: 'inherit' | 'none';
      disabled: {
        mcp_servers: string[];
        plugins: string[];
        skills: string[];
        apps: boolean;
        hooks: boolean;
      };
      loaded: {
        mcp_servers: string[];
        plugins: string[];
        skills: string[];
        apps: boolean;
        hooks: boolean;
      };
      configured_skills?: {
        allowlist: string[];
        denied: string[];
        source: 'sdk_options_and_permission_rules';
      };
      not_applied?: { item: string; reason: string }[];
    }
  | { kind: 'quota.updated'; windows: QuotaWindow[] }
  | { kind: 'runtime.disconnected'; reason: string }
  | { kind: 'turn.started' }
  | {
      kind: 'turn.retrying';
      attempt: number;
      retry_at?: number;
      reason: 'rate_limit' | 'overloaded' | 'network';
    }
  | { kind: 'message.delta'; text: string }
  | { kind: 'writer_handoff.reply_text'; text: string }
  | { kind: 'reasoning'; text: string; summary?: true }
  | {
      kind: 'tool.started';
      tool_call_id: string;
      name: string;
      input?: unknown;
      app?: { server: string; resource_uri: string };
    }
  | { kind: 'visual.drawing'; tool_call_id: string; received_bytes: number }
  | {
      kind: 'tool.completed';
      tool_call_id: string;
      ok: boolean;
      output?: unknown;
      duration_ms?: number;
      app_result?: {
        content: unknown[];
        structuredContent?: unknown;
        isError?: boolean;
        _meta?: Record<string, unknown>;
      };
      images?: { mime: string; data: string }[];
      artifact?: { url: string; path: string; title?: string; version?: string };
    }
  | {
      kind: 'permission.requested';
      request_id: string;
      tool?: string;
      command?: string;
      rule?: string;
      project_rule_supported?: boolean;
      detail?: unknown;
    }
  | {
      kind: 'permission.resolved';
      request_id: string;
      decision: PermissionDecision;
      cancelled?: true;
    }
  | {
      kind: 'usage.updated';
      auto_compact_at_tokens?: number;
      cost_usd?: number;
      cost_source: CostSource;
      input_tokens?: number;
      cached_input_tokens?: number;
      cache_write_input_tokens?: number;
      output_tokens?: number;
      reasoning_output_tokens?: number;
      context_tokens?: number;
      context_window?: number;
      context_breakdown?: ContextBreakdown;
    }
  | { kind: 'context.compacting'; trigger: 'auto' | 'manual'; pre_tokens?: number }
  | {
      kind: 'context.compacted';
      trigger?: 'auto' | 'manual';
      pre_tokens?: number;
    }
  | { kind: 'title.generated'; title: string }
  | { kind: 'background.changed'; tasks: BackgroundTask[] }
  | { kind: 'fast_mode.changed'; state: 'on' | 'off' | 'cooldown'; reason?: string }
  | {
      kind: 'turn.completed';
      native_history_end?: string;
      status: 'completed' | 'failed' | 'interrupted';
      error?: string;
      error_code?: string;
      resets_at?: number;
    }
  | { kind: 'session.exited'; code?: number | null; signal?: string | null }
  | {
      kind: 'task.started';
      task: Omit<
        SessionTask,
        | 'session_id'
        | 'state'
        | 'ended_at'
        | 'end_reason'
        | 'usage'
        | 'last_tool'
        | 'summary'
        | 'output_file'
      >;
    }
  | {
      kind: 'task.progress';
      task_id: string;
      usage?: SessionTask['usage'];
      last_tool?: string;
      summary?: string;
    }
  | {
      kind: 'task.ended';
      task_id: string;
      state: 'completed' | 'failed' | 'stopped';
      summary?: string;
      usage?: SessionTask['usage'];
      output_file?: string;
    }
  | { kind: 'error'; message: string }
  | { kind: 'native' }
);
export type AgentEventSink = (event: AgentEvent) => void;
export interface RuntimeStatus {
  runtime: string;
  installed: boolean;
  version: string | null;
  min_version: string | null;
  version_ok: boolean | null;
  auth: {
    state: 'ok' | 'logged_out' | 'unsupported_channel' | 'unknown';
    email?: string;
    plan?: string;
    reason?: string;
  };
  checked_at: string;
  error?: string;
}
export interface HarnessAdapter {
  supportsHandoffConfirmation?: true;
  name: string;
  report: CapabilityReport;
  backendProtocols?: readonly string[];
  questionTool?: string;
  generatesTitles?: boolean;
  probe(): Promise<CapabilityReport>;
  inventory?(cwd: string): Promise<ExtensionInventory>;
  models?(cwd: string): Promise<RuntimeModel[]>;
  reconnect?(): Promise<void>;
  mcpStatus?(cwd: string, handle?: SessionHandle): Promise<McpServerStatus[]>;
  reconnectMcp?(server: string, handle: SessionHandle): Promise<void>;
  readMcpResource?(
    handle: SessionHandle,
    server: string,
    uri: string,
  ): Promise<McpResourceContents>;
  callMcpTool?(
    handle: SessionHandle,
    server: string,
    tool: string,
    args: Record<string, unknown> | undefined,
  ): Promise<McpToolResult>;
  findMcpTool?(
    handle: SessionHandle,
    server: string,
    tool: string,
  ): Promise<{ visibility?: string[] } | undefined>;
  preflight?(): Promise<Omit<RuntimeStatus, 'runtime' | 'checked_at'>>;
  start(spec: SessionSpec, sink: AgentEventSink): Promise<SessionHandle>;
  resume?(
    spec: SessionSpec,
    native_session_id: string,
    sink: AgentEventSink,
  ): Promise<SessionHandle>;
  inspect(handle: SessionHandle): Promise<NativeStatus>;
  attach?(
    handle: SessionHandle,
    cursor: string | undefined,
    sink: AgentEventSink,
  ): Promise<Receipt>;
  send(handle: SessionHandle, turn: UserTurn): Promise<DeliveryReceipt>;
  steer?(handle: SessionHandle, turn: UserTurn): Promise<DeliveryReceipt>;
  interrupt?(handle: SessionHandle): Promise<Receipt>;
  stopBackground?(handle: SessionHandle, taskId: string): Promise<void>;
  setPermissionMode?(
    handle: SessionHandle,
    mode: NonNullable<SessionSpec['permission_mode']>,
  ): Promise<Receipt>;
  setFastMode?(handle: SessionHandle, fast: boolean): Promise<Receipt>;
  setUltracode?(handle: SessionHandle, ultracode: boolean): Promise<Receipt>;
  setTurnReadOnly?(handle: SessionHandle, readOnly: boolean): void;
  setModel?(
    handle: SessionHandle,
    model: string,
    effort: EffortLevel | undefined,
    fast?: boolean,
  ): Promise<Receipt>;
  answerPermission(
    handle: SessionHandle,
    request_id: string,
    decision: PermissionDecision,
    answers?: Record<string, string>,
    reason?: string,
  ): Promise<Receipt>;
  cancel(handle: SessionHandle, deadline: number): Promise<CancelReceipt>;
  close(handle: SessionHandle, deadline: number): Promise<CancelReceipt>;
}

export interface McpServerStatus {
  name: string;
  state: 'connected' | 'failed' | 'needs_sign_in' | 'pending' | 'disabled' | 'unknown';
  reason?: string;
}

export interface McpResourceContents {
  contents: {
    uri: string;
    mimeType?: string;
    text?: string;
    blob?: string;
    _meta?: Record<string, unknown>;
  }[];
}

export interface McpToolResult {
  content: unknown[];
  structuredContent?: unknown;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

export interface ProjectBrief extends Entity {
  project_id: string;
  goal: string;
  goals: string[];
  non_goals: string[];
  created_at: number;
  updated_by: string;
}
export interface ProjectRead {
  memory?: import('./memory.js').MemoryContext;
  project: Project;
  brief?: ProjectBrief;
  cursor: number;
  you?: { session_id: string; role: Role };
  budget?: { input_tokens: number; used_input_tokens: number; left: number } | null;
  session_defaults?: SessionDefaults | null;
}

export type ProposableSettingCommand =
  | 'project.gate.set'
  | 'workflow.policy.set'
  | 'project.sessionDefaults.set'
  | 'project.extensions.set';

export interface SettingProposal extends Entity {
  project_id: string;
  session_id: string;
  command: ProposableSettingCommand;
  input: Record<string, unknown>;
  reason: string;
  state: 'pending' | 'approved' | 'rejected' | 'failed';
  before: Record<string, unknown>;
  created_at: number;
  decided_at?: number;
  error?: string;
  notified_at?: number;
}

export interface ProjectPlan extends Entity {
  project_id: string;
  session_id: string;
  revision_required?: true;
  milestones: PlanMilestone[];
  items: PlanItem[];
  updated_at: string;
}
export interface PlanMilestone {
  id: string;
  title: string;
  checks?: NonNullable<Project['gates']>[string];
  require_user_accept?: true;
  done?: { at: string; by: 'auto' | 'user' };
  check_run?: MilestoneCheckRun;
}
export interface MilestoneCheckRun {
  id: string;
  commit?: string;
  started_at: string;
  finished_at?: string;
  results: NonNullable<LandingItem['gate_results']>;
  failed?: string;
  error?: string;
}
export interface PlanItem {
  id: string;
  title: string;
  milestone?: string;
  depends_on?: string[];
  session_ids?: string[];
  named_at?: Record<string, string>;
  acceptance?: string[];
  dropped?: true;
  accepted?: { at: string };
}

export * from './memory.js';
