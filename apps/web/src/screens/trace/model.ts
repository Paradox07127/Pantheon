import type { TraceSpan } from '@pantheon/domain';
import type { ProjectCollab, ProjectHeatmap, ProjectTrace, TraceStats } from '@pantheon/protocol';
import type { DaemonEvent } from '../../data/sync';
import { toolLabel } from '../../data/tool-calls';
import { t } from '../../i18n';
import { timeAxis } from '../../lib/time-axis';
import { shortDateText } from '../../lib/time-text';
import { shortSha } from '../../data/format';

export type TraceLaneView = ProjectTrace['lanes'][number];
export type TraceTurn = TraceLaneView['turns'][number];
export type TraceBucket = ProjectTrace['buckets'][number];
export type TraceSubagent = ProjectCollab['subagents'][number];
export type HeatCommit = ProjectHeatmap['commits'][number];

interface HeatCell {
  day: string;
  calls: number;
  level: 0 | 1 | 2 | 3 | 4;
  error: boolean;
  errors: number;
  commits: number;
}

interface HourCell {
  hour: number;
  calls: number;
  errors: number;
  level: HeatCell['level'];
}

interface LaneAnalysis {
  tools: { name: string; count: number }[];
  files: { path: string; count: number }[];
  commits: HeatCommit[];
}

export interface TraceWindow {
  from: number;
  to: number;
}

export type TraceRow =
  | { kind: 'session'; key: string; lane: TraceLaneView; stats: TraceStats }
  | { kind: 'turn'; key: string; lane: TraceLaneView; turn: TraceTurn }
  | {
      kind: 'step';
      key: string;
      lane: TraceLaneView;
      turn: TraceTurn;
      span: TraceSpan;
      depth: number;
    }
  | { kind: 'subagent'; key: string; lane: TraceLaneView; agent: TraceSubagent; below: number }
  | { kind: 'more'; key: string; lane: TraceLaneView; agents: TraceSubagent[] };

export interface TraceSteps {
  turnKey: string;
  spans: TraceSpan[];
}

export type TraceEventKind = 'approval' | 'gate' | 'merge' | 'plan' | 'model' | 'session';
export const TRACE_EVENT_KINDS: readonly TraceEventKind[] = [
  'approval',
  'gate',
  'merge',
  'plan',
  'model',
  'session',
];

export type TraceEventWhat =
  | 'asked'
  | 'allowed'
  | 'allowed_session'
  | 'denied'
  | 'withdrawn'
  | 'gate_passed'
  | 'gate_failed'
  | 'merged'
  | 'merge_blocked'
  | 'planned'
  | 'dispatched'
  | 'question'
  | 'model_changed'
  | 'opened'
  | 'closed';

export interface TraceEvent {
  id: string;
  at: number;
  sessionId: string;
  kind: TraceEventKind;
  what: TraceEventWhat;
  detail: string | null;
  input?: string | null;
  waitedMs?: number | null;
  checks?: { passed: number; failed: number; skipped: number };
  tasks?: number;
  added?: number;
  removed?: number;
  run?: number;
}

export type TracePreset = '1h' | '24h' | '7d' | '30d';

export type ReplaySpeed = 1 | 4 | 16;
export type ReplayMode = 'event' | 'time';

export const ROW_HEIGHT = 30;
const OVERSCAN = 8;
const IDLE_MS = 60_000;
const GAP_SHARE = 0.05;
export const MIN_VIEW_MS = 60_000;
const MAX_DEPTH = 2;
const MAX_SUBAGENTS = 6;
const REPLAY_MS = 60_000;
const EVENT_MS = 880;

export function turnSpan(turn: TraceTurn, window: TraceWindow): [number, number] | null {
  if (turn.start === null) return null;
  const end =
    turn.end ??
    (turn.status === 'running'
      ? window.to
      : Math.max(turn.start, ...turn.segments.map((seg) => seg.to)));
  if (end < window.from || turn.start > window.to) return null;
  return [Math.max(turn.start, window.from), Math.min(end, window.to)];
}

const failed = (turn: TraceTurn) =>
  turn.status === 'error' || turn.segments.some((seg) => seg.kind === 'error');

export function windowLanes(trace: ProjectTrace, window: TraceWindow): ProjectTrace {
  const lanes = trace.lanes.flatMap((lane) => {
    const turns = lane.turns.filter((turn) =>
      turn.start === null
        ? turn.end === null || (turn.end >= window.from && turn.end <= window.to)
        : turnSpan(turn, window),
    );
    if (turns.length === lane.turns.length) return [lane];
    const stats = { ...lane.stats, turns: turns.length, error: turns.filter(failed).length };
    return turns.length ? [{ ...lane, stats, turns }] : [];
  });
  return { ...trace, lanes };
}

export function traceAxis(trace: ProjectTrace, window: TraceWindow) {
  const busy = trace.lanes.flatMap((lane) =>
    lane.turns.flatMap((turn) => {
      const span = turnSpan(turn, window);
      return span ? [span] : [];
    }),
  );
  return timeAxis(
    busy,
    window.from,
    window.to,
    Math.max(IDLE_MS, (window.to - window.from) * GAP_SHARE),
  );
}

export function eventWindow(
  at: number,
  view: TraceWindow | null,
  full: TraceWindow,
): TraceWindow | null {
  const length = view ? view.to - view.from : Math.max(MIN_VIEW_MS, (full.to - full.from) / 10);
  if (length >= full.to - full.from) return null;
  const from = Math.min(full.to - length, Math.max(full.from, at - length / 2));
  return { from, to: from + length };
}

const EVENT_KIND: Record<string, TraceEventKind> = {
  'agent.permission.requested': 'approval',
  'agent.permission.resolved': 'approval',
  'session.gate_checked': 'gate',
  'session.merged': 'merge',
  'session.merge_blocked': 'merge',
  'board.plan_updated': 'plan',
  'task.dispatched': 'plan',
  'lead.question_asked': 'plan',
  'lead.question_answered': 'plan',
  'session.model_changed': 'model',
  'session.opened': 'session',
  'session.closed': 'session',
};

const isTraceEvent = (event: Pick<DaemonEvent, 'kind'>): boolean =>
  Object.hasOwn(EVENT_KIND, event.kind);

export const keepTraceEvent = (event: Pick<DaemonEvent, 'kind'>): boolean =>
  isTraceEvent(event) || event.kind === 'review.requested';

export type SessionPurpose = 'plan_review' | 'code_review' | 'change_story' | 'intro';

export function sessionPurposes(events: readonly DaemonEvent[]): Map<string, SessionPurpose> {
  const planReviews = new Set<string>();
  for (const event of events)
    if (event.kind === 'review.requested' && field(event.payload, 'plan') !== undefined)
      planReviews.add(event.aggregate_id);
  const purposes = new Map<string, SessionPurpose>();
  for (const event of events) {
    if (event.kind !== 'session.opened') continue;
    const review = text(field(event.payload, 'review_id'));
    const purpose = field(event.payload, 'purpose');
    if (review)
      purposes.set(event.aggregate_id, planReviews.has(review) ? 'plan_review' : 'code_review');
    else if (purpose === 'change_story' || purpose === 'intro')
      purposes.set(event.aggregate_id, purpose);
  }
  return purposes;
}

function purposeTitle(purpose: SessionPurpose, runtime: string): string {
  switch (purpose) {
    case 'plan_review':
      return t(
        { id: 'trace.session.planReview', defaultMessage: '{runtime} plan review' },
        { runtime },
      );
    case 'code_review':
      return t(
        { id: 'trace.session.codeReview', defaultMessage: '{runtime} code review' },
        { runtime },
      );
    case 'change_story':
      return t({ id: 'trace.session.changeStory', defaultMessage: 'Change story' });
    case 'intro':
      return t({ id: 'trace.session.intro', defaultMessage: 'Project intro' });
  }
}

export function namedLanes(
  trace: ProjectTrace,
  purposes: ReadonlyMap<string, SessionPurpose>,
  runtimeName: (runtime: string) => string,
): ProjectTrace {
  const name = (lane: TraceLaneView['lane']) => {
    const purpose = lane.title ? undefined : purposes.get(lane.session_id ?? lane.key);
    return purpose && purposeTitle(purpose, runtimeName(lane.runtime));
  };
  if (!trace.lanes.some((row) => name(row.lane))) return trace;
  return {
    ...trace,
    lanes: trace.lanes.map((row) => {
      const title = name(row.lane);
      return title ? { ...row, lane: { ...row.lane, title } } : row;
    }),
  };
}

const SPAWN_CALLS = new Set(['collaboration.spawn_agent', 'spawn_agent', 'Task', 'Agent']);

export const subagentName = (name: string): string =>
  SPAWN_CALLS.has(name) || !name
    ? t({ id: 'trace.now.subagent', defaultMessage: 'Subagent' })
    : name;

const field = (payload: unknown, key: string): unknown =>
  payload && typeof payload === 'object' ? (payload as Record<string, unknown>)[key] : undefined;
const text = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;
const count = (value: unknown): number | null => (typeof value === 'number' ? value : null);

type GateResult = { name?: unknown; exit_code?: unknown; timed_out?: unknown; skipped?: unknown };

export function traceEvents(events: readonly DaemonEvent[]): TraceEvent[] {
  const rows: TraceEvent[] = [];
  const asked = new Map<string, TraceEvent>();
  const runs = new Map<string, number>();
  const planTasks = new Map<string, number>();
  for (const event of [...events].sort((a, b) => a.sequence - b.sequence)) {
    const kind = Object.hasOwn(EVENT_KIND, event.kind) ? EVENT_KIND[event.kind]! : null;
    if (!kind) continue;
    const p = event.payload;
    const sessionId = text(field(p, 'session_id')) ?? event.aggregate_id;
    const row = (what: TraceEventWhat, detail: string | null): TraceEvent => ({
      id: event.event_id,
      at: event.created_at,
      sessionId,
      kind,
      what,
      detail,
    });
    switch (event.kind) {
      case 'agent.permission.requested': {
        const tool = text(field(p, 'tool'));
        const input = tool ? toolLabel(tool, field(field(p, 'detail'), 'input')).detail : '';
        const next = { ...row('asked', tool), input: input || null, waitedMs: null };
        const request = text(field(p, 'request_id'));
        if (request) asked.set(`${sessionId}:${request}`, next);
        rows.push(next);
        break;
      }
      case 'agent.permission.resolved': {
        const request = asked.get(`${sessionId}:${text(field(p, 'request_id'))}`);
        if (request) request.waitedMs = event.created_at - request.at;
        const decision = field(p, 'decision');
        const what: TraceEventWhat =
          field(p, 'cancelled') === true
            ? 'withdrawn'
            : decision === 'allow'
              ? 'allowed'
              : decision === 'allow_session'
                ? 'allowed_session'
                : 'denied';
        rows.push({ ...row(what, request?.detail ?? null), input: request?.input ?? null });
        break;
      }
      case 'session.gate_checked': {
        const results = (
          Array.isArray(field(p, 'results')) ? field(p, 'results') : []
        ) as GateResult[];
        const failed = results.find(
          (r) => r.skipped !== true && (r.timed_out === true || r.exit_code !== 0),
        );
        const run = (runs.get(sessionId) ?? 0) + 1;
        runs.set(sessionId, run);
        const skipped = results.filter((r) => r.skipped === true).length;
        const failures = results.filter(
          (r) => r.skipped !== true && (r.timed_out === true || r.exit_code !== 0),
        ).length;
        rows.push({
          ...row(failed ? 'gate_failed' : 'gate_passed', failed ? text(failed.name) : null),
          run,
          checks: { passed: results.length - skipped - failures, failed: failures, skipped },
        });
        break;
      }
      case 'session.merged': {
        const sha = text(field(p, 'to_sha'));
        const added = count(field(p, 'additions'));
        const removed = count(field(p, 'deletions'));
        rows.push({
          ...row('merged', sha && shortSha(sha)),
          ...(added !== null && removed !== null && { added, removed }),
        });
        break;
      }
      case 'session.merge_blocked':
        rows.push(row('merge_blocked', text(field(p, 'reason'))));
        break;
      case 'board.plan_updated': {
        const tasks = field(p, 'tasks');
        const n = Array.isArray(tasks) ? tasks.length : 0;
        if (n > 0 && planTasks.get(sessionId) !== n)
          rows.push({ ...row('planned', text(field(p, 'headline'))), tasks: n });
        planTasks.set(sessionId, n);
        break;
      }
      case 'task.dispatched':
        rows.push(row('dispatched', null));
        break;
      case 'lead.question_asked': {
        const next = { ...row('question', text(field(p, 'question'))), waitedMs: null };
        asked.set(`${sessionId}:question:${text(field(p, 'id'))}`, next);
        rows.push(next);
        break;
      }
      case 'lead.question_answered': {
        const question = asked.get(`${sessionId}:question:${text(field(p, 'id'))}`);
        if (question) question.waitedMs = event.created_at - question.at;
        break;
      }
      case 'session.model_changed':
        rows.push(row('model_changed', text(field(p, 'model'))));
        break;
      default:
        rows.push(row(event.kind === 'session.opened' ? 'opened' : 'closed', null));
    }
  }
  return rows.reverse();
}

export function dayOf(at: number): string {
  const date = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function eventDays(rows: readonly TraceEvent[]): { day: string; rows: TraceEvent[] }[] {
  const days: { day: string; rows: TraceEvent[] }[] = [];
  for (const row of rows) {
    const day = dayOf(row.at);
    const last = days.at(-1);
    if (last?.day === day) last.rows.push(row);
    else days.push({ day, rows: [row] });
  }
  return days;
}

export function stepRows(
  spans: readonly TraceSpan[],
  turnId: string,
): { span: TraceSpan; depth: number }[] {
  const steps = spans.filter((span) => span.kind !== 'turn');
  const byId = new Map(steps.map((span) => [span.id, span]));
  const depthOf = (span: TraceSpan) => {
    let depth = 0;
    for (let at = span; depth < MAX_DEPTH; depth++) {
      const parent = at.parent === null || at.parent === turnId ? undefined : byId.get(at.parent);
      if (!parent) break;
      at = parent;
    }
    return depth;
  };
  return steps
    .sort(
      (a, b) =>
        (a.start ?? Infinity) - (b.start ?? Infinity) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
    .map((span) => ({ span, depth: depthOf(span) }));
}

export function traceRows(
  trace: ProjectTrace,
  open: ReadonlySet<string>,
  steps: TraceSteps | null = null,
  subagents: readonly TraceSubagent[] = [],
): TraceRow[] {
  const bySession = new Map<string, TraceSubagent[]>();
  for (const agent of subagents)
    bySession.set(agent.session_id, [...(bySession.get(agent.session_id) ?? []), agent]);
  return trace.lanes.flatMap((lane): TraceRow[] => {
    const key = lane.lane.key;
    const head: TraceRow = { kind: 'session', key, lane, stats: lane.stats };
    const agents =
      lane.lane.source === 'external'
        ? []
        : [...(bySession.get(key) ?? [])].sort(
            (a, b) =>
              a.start - b.start || (a.span_id < b.span_id ? -1 : a.span_id > b.span_id ? 1 : 0),
          );
    const listed =
      open.has(key) || agents.length <= MAX_SUBAGENTS ? agents : agents.slice(0, MAX_SUBAGENTS - 1);
    const forks = listed.map((agent, i): TraceRow => ({
      kind: 'subagent',
      key: `${key}/subagent:${agent.span_id}`,
      lane,
      agent,
      below: i + 1,
    }));
    if (listed.length < agents.length)
      forks.push({
        kind: 'more',
        key: `${key}/subagents`,
        lane,
        agents: agents.slice(listed.length),
      });
    if (!open.has(key)) return [head, ...forks];
    return [
      head,
      ...forks,
      ...lane.turns.flatMap((turn): TraceRow[] => {
        const row: TraceRow = { kind: 'turn', key: `${key}/${turn.id}`, lane, turn };
        if (!steps || row.key !== steps.turnKey) return [row];
        return [
          row,
          ...stepRows(steps.spans, turn.id).map(({ span, depth }): TraceRow => ({
            kind: 'step',
            key: `${row.key}/${span.id}`,
            lane,
            turn,
            span,
            depth,
          })),
        ];
      }),
    ];
  });
}

export function zoomWindow(
  view: TraceWindow,
  full: TraceWindow,
  at: number,
  factor: number,
  trace: ProjectTrace,
): TraceWindow | null {
  const fullLength = full.to - full.from;
  const next = Math.min(fullLength, Math.max(MIN_VIEW_MS, (view.to - view.from) * factor));
  if (next >= fullLength) return null;
  const share = traceAxis(trace, view).position(at);
  const placed = (from: number) => traceAxis(trace, { from, to: from + next }).position(at);
  let lo = full.from;
  let hi = full.to - next;
  if (placed(lo) <= share) hi = lo;
  else if (placed(hi) >= share) lo = hi;
  while (hi - lo > 0.01) {
    const mid = (lo + hi) / 2;
    if (placed(mid) > share) lo = mid;
    else hi = mid;
  }
  return { from: lo, to: lo + next };
}

export function turnWindow(start: number, end: number, full: TraceWindow): TraceWindow | null {
  const length = Math.max(MIN_VIEW_MS, (end - start) * 1.1);
  if (length >= full.to - full.from) return null;
  const from = Math.min(full.to - length, Math.max(full.from, (start + end - length) / 2));
  return { from, to: from + length };
}

export function panWindow(view: TraceWindow, full: TraceWindow, deltaMs: number): TraceWindow {
  const length = view.to - view.from;
  const from = Math.min(full.to - length, Math.max(full.from, view.from + deltaMs));
  return { from, to: from + length };
}

export function replayStep(share: number, dtMs: number, speed: ReplaySpeed): number | null {
  const next = share + dtMs / (REPLAY_MS / speed);
  return next >= 1 ? null : next;
}

export function eventReplayStep(
  share: number,
  dtMs: number,
  speed: ReplaySpeed,
  steps: readonly number[],
): number | null {
  let i = steps.findIndex((at) => at > share);
  if (i < 0) return null;
  let at = share;
  let left = dtMs / (EVENT_MS / speed);
  for (;;) {
    const from = i === 0 ? 0 : steps[i - 1]!;
    const to = steps[i]!;
    const need = (to - at) / (to - from);
    if (left < need) return at + left * (to - from);
    left -= need;
    at = to;
    if (++i === steps.length) return at;
  }
}

interface ReplayTotals {
  activeMs: number;
  running: number;
  calls: number;
  errors: number;
  tokens: number;
  unreported: number;
}

function countUpTo(sorted: readonly number[], value: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function prefix(values: readonly number[]): number[] {
  const sums = [0];
  for (const value of values) sums.push(sums.at(-1)! + value);
  return sums;
}

function union(spans: readonly (readonly [number, number])[]): [number, number][] {
  const joined: [number, number][] = [];
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = joined.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else joined.push([start, end]);
  }
  return joined;
}

export function replayTotals(
  trace: ProjectTrace,
  window: TraceWindow,
): (time: number) => ReplayTotals {
  const buckets = [...trace.buckets].sort((a, b) => a.at - b.at);
  const bucketAt = buckets.map((b) => b.at);
  const calls = prefix(buckets.map((b) => b.llm + b.tool));
  const errors = prefix(buckets.map((b) => b.error));

  const origin = window.from;
  const parts: { start: number; end: number; tokens: number; rate: number }[] = [];
  const unreported: number[] = [];
  const laneSpans: [number, number][] = [];
  for (const lane of trace.lanes) {
    const own: [number, number][] = [];
    for (const turn of lane.turns) {
      const span = turnSpan(turn, window);
      if (span) own.push([span[0] - origin, span[1] - origin]);
      const [start, end] = span
        ? [span[0] - origin, span[1] - origin]
        : [(turn.end ?? origin) - origin, (turn.end ?? origin) - origin];
      const tokens = turn.tokens ? turn.tokens.input + turn.tokens.output : 0;
      if (!turn.tokens) unreported.push(start);
      parts.push({ start, end, tokens, rate: end > start ? tokens / (end - start) : 0 });
    }
    laneSpans.push(...union(own));
  }
  unreported.sort((a, b) => a - b);
  const laneStarts = laneSpans.map(([start]) => start).sort((a, b) => a - b);
  const laneEnds = laneSpans.map(([, end]) => end).sort((a, b) => a - b);
  const busy = union(laneSpans);
  const busyStarts = busy.map(([start]) => start);
  const busyMs = prefix(busy.map(([start, end]) => end - start));
  const byStart = [...parts].sort((a, b) => a.start - b.start);
  const starts = byStart.map((p) => p.start);
  const startRate = prefix(byStart.map((p) => p.rate));
  const startRateAt = prefix(byStart.map((p) => p.rate * p.start));
  const byEnd = [...parts].sort((a, b) => a.end - b.end);
  const ends = byEnd.map((p) => p.end);
  const endRate = prefix(byEnd.map((p) => p.rate));
  const endRateAt = prefix(byEnd.map((p) => p.rate * p.start));
  const endTokens = prefix(byEnd.map((p) => p.tokens));

  return (time) => {
    const t = time - origin;
    const b = countUpTo(bucketAt, time);
    const k = countUpTo(busyStarts, t);
    const last = busy[k - 1];
    const s = countUpTo(starts, t);
    const e = countUpTo(ends, t);
    const tokens =
      endTokens[e]! + t * (startRate[s]! - endRate[e]!) - (startRateAt[s]! - endRateAt[e]!);
    return {
      activeMs: last ? busyMs[k - 1]! + Math.min(t, last[1]) - last[0] : 0,
      running: countUpTo(laneStarts, t) - countUpTo(laneEnds, t),
      calls: calls[b]!,
      errors: errors[b]!,
      tokens: Math.max(0, Math.round(tokens)),
      unreported: countUpTo(unreported, t),
    };
  };
}

export function presetWindow(preset: TracePreset, now: number): { from: number; bucketMs: number } {
  const floor = (ms: number, step: number) => Math.floor(ms / step) * step;
  const daysBack = (days: number) => {
    const from = new Date(now);
    from.setHours(0, 0, 0, 0);
    from.setDate(from.getDate() - days);
    return from.getTime();
  };
  switch (preset) {
    case '1h':
      return { from: floor(now - 3_600_000, 60_000), bucketMs: 60_000 };
    case '24h':
      return { from: floor(now - 86_400_000, 900_000), bucketMs: 900_000 };
    case '7d':
      return { from: daysBack(6), bucketMs: 3_600_000 };
    case '30d':
      return { from: daysBack(29), bucketMs: 14_400_000 };
  }
}

export function visibleWindow(
  count: number,
  scrollTop: number,
  viewportHeight: number,
): { first: number; last: number } {
  const first = Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN;
  const last = Math.ceil((scrollTop + viewportHeight) / ROW_HEIGHT) - 1 + OVERSCAN;
  return {
    first: Math.min(Math.max(0, first), Math.max(0, count - 1)),
    last: Math.max(-1, Math.min(count - 1, last)),
  };
}

export function firstError(trace: ProjectTrace): { laneKey: string; turnId: string | null } | null {
  let found: { laneKey: string; turnId: string; start: number } | null = null;
  for (const lane of trace.lanes)
    for (const turn of lane.turns) {
      if (!failed(turn)) continue;
      const start = turn.start ?? Infinity;
      if (!found || start < found.start) found = { laneKey: lane.lane.key, turnId: turn.id, start };
    }
  if (found) return { laneKey: found.laneKey, turnId: found.turnId };
  const lane = trace.lanes.find((lane) => lane.stats.error > 0);
  return lane ? { laneKey: lane.lane.key, turnId: null } : null;
}

export function stripBars(
  buckets: readonly TraceBucket[],
  maxHeight: number,
): { at: number; llm: number; tool: number; error: boolean }[] {
  const max = Math.max(0, ...buckets.map((b) => b.llm + b.tool));
  const scale = (n: number) => (max ? (n / max) * maxHeight : 0);
  return buckets.map((b) => ({
    at: b.at,
    llm: scale(b.llm),
    tool: scale(b.tool),
    error: b.error > 0,
  }));
}

const quantile = (sorted: readonly number[], q: number) => {
  const at = (sorted.length - 1) * q;
  const low = Math.floor(at);
  return sorted[low]! + (sorted[Math.min(low + 1, sorted.length - 1)]! - sorted[low]!) * (at - low);
};

export function levels(values: readonly number[]): (n: number) => HeatCell['level'] {
  const sorted = values.filter((n) => n > 0).sort((a, b) => a - b);
  const cuts = sorted.length ? [0.25, 0.5, 0.75].map((q) => quantile(sorted, q)) : [];
  return (n) => (n === 0 ? 0 : ((cuts.filter((cut) => n > cut).length + 1) as HeatCell['level']));
}

export function heatCells(heatmap: ProjectHeatmap): {
  days: string[];
  lanes: { key: string; title: string; cells: HeatCell[] }[];
  commits: { day: string; count: number }[];
} {
  const level = levels(
    heatmap.lanes.flatMap((lane) => lane.cells.map((cell) => cell.llm + cell.tool)),
  );
  const lanes = heatmap.lanes.map((lane) => {
    const byDay = new Map(lane.cells.map((cell) => [cell.day, cell]));
    return {
      key: lane.key,
      title: lane.title,
      cells: heatmap.days.map((day): HeatCell => {
        const cell = byDay.get(day);
        const n = cell ? cell.llm + cell.tool : 0;
        return {
          day,
          calls: n,
          level: level(n),
          error: (cell?.error ?? 0) > 0,
          errors: cell?.error ?? 0,
          commits: cell?.commits ?? 0,
        };
      }),
    };
  });
  const perDay = new Map<string, number>();
  for (const commit of heatmap.commits) perDay.set(commit.day, (perDay.get(commit.day) ?? 0) + 1);
  return {
    days: heatmap.days,
    lanes,
    commits: heatmap.days.map((day) => ({ day, count: perDay.get(day) ?? 0 })),
  };
}

export function hourCells(heatmap: ProjectHeatmap): {
  days: string[];
  hours: { day: string; cells: HourCell[] }[];
} {
  const level = levels(heatmap.hours.flatMap((day) => day.calls));
  return {
    days: heatmap.days,
    hours: heatmap.hours.map((day) => ({
      day: day.day,
      cells: Array.from({ length: 24 }, (_, hour): HourCell => {
        const calls = day.calls[hour] ?? 0;
        return { hour, calls, errors: day.errors[hour] ?? 0, level: level(calls) };
      }),
    })),
  };
}

const top = (counts: Map<string, number>, n: number) =>
  [...counts].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0)).slice(0, n);

const bump = (counts: Map<string, number>, key: string) =>
  counts.set(key, (counts.get(key) ?? 0) + 1);

export function laneAnalysis(
  spans: readonly TraceSpan[],
  commits: readonly HeatCommit[],
  laneKey: string,
): LaneAnalysis {
  const turns = new Set(spans.filter((span) => span.kind === 'turn').map((span) => span.id));
  const tools = new Map<string, number>();
  const files = new Map<string, number>();
  for (const span of spans) {
    if (
      (span.kind === 'tool' || span.kind === 'subagent') &&
      (span.parent === null || turns.has(span.parent))
    )
      bump(tools, span.name);
    for (const path of span.files ?? []) bump(files, path);
  }
  return {
    tools: top(tools, 5).map(([name, count]) => ({ name, count })),
    files: top(files, 10).map(([path, count]) => ({ path, count })),
    commits: commits
      .filter((commit) => commit.lane_key === laneKey)
      .sort((a, b) => b.at - a.at || (a.sha < b.sha ? -1 : a.sha > b.sha ? 1 : 0)),
  };
}

export function laneStats(spans: readonly TraceSpan[], now: number): TraceStats {
  const turns = spans.filter((span) => span.kind === 'turn');
  const steps = spans.filter((span) => span.kind !== 'turn');
  const stats: TraceStats = {
    sessions: 1,
    turns: turns.length,
    llm: steps.filter((span) => span.kind === 'llm').length,
    tool: steps.filter((span) => span.kind === 'tool' || span.kind === 'subagent').length,
    error: spans.filter((span) => span.status === 'error').length,
    tokens: { input: 0, output: 0 },
    active_ms: 0,
    commits: steps.filter((span) => span.commit).length,
  };
  for (const turn of turns) {
    const own = turn.tokens
      ? [turn.tokens]
      : steps.flatMap((span) =>
          span.turn === turn.id && span.kind === 'llm' && span.tokens ? [span.tokens] : [],
        );
    for (const tokens of own) {
      stats.tokens.input += tokens.input;
      stats.tokens.output += tokens.output;
    }
  }
  const intervals = turns
    .flatMap((turn) => {
      const end = turn.end ?? (turn.status === 'running' ? now : null);
      return turn.start === null || end === null ? [] : [[turn.start, end] as const];
    })
    .filter(([a, b]) => a < b)
    .sort((a, b) => a[0] - b[0]);
  let reached = -Infinity;
  for (const [a, b] of intervals) {
    const start = Math.max(a, reached);
    if (b > start) stats.active_ms += b - start;
    reached = Math.max(reached, b);
  }
  return stats;
}

export function dayWindow(day: string): TraceWindow {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return { from: new Date(y, m - 1, d).getTime(), to: new Date(y, m - 1, d + 1).getTime() };
}

export function hourWindow(day: string, hour: number): TraceWindow {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return {
    from: new Date(y, m - 1, d, hour).getTime(),
    to: new Date(y, m - 1, d, hour + 1).getTime(),
  };
}

export function dayLabel(day: string): string {
  const [, , d] = day.split('-').map(Number) as [number, number, number];
  return d === 1 ? dayName(day) : String(d);
}

export function dayName(day: string): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return shortDateText(new Date(y, m - 1, d));
}

export interface Picked {
  key: string;
  title: string;
}

export type Lane = ProjectTrace['lanes'][number]['lane'];

export const untitledText = () =>
  t({ id: 'trace.session.untitled', defaultMessage: 'Untitled session' });

export const NO_SUBAGENTS: TraceSubagent[] = [];
