import type { SessionTrace, WorkbenchSession } from '@pantheon/protocol';
import { listedTitle } from '../../lib/daemon-text';

type TraceSpan = SessionTrace['spans'][number];
type Phase = NonNullable<WorkbenchSession['run']>['phase'];

export type RunStatus = 'running' | 'waiting' | 'ready' | 'ok' | 'error' | 'idle';

export interface RunCall {
  id: string;
  kind: 'llm' | 'tool' | 'compact';
  name: string;
  status: TraceSpan['status'];
  start: number | null;
  end: number | null;
  tokens: number;
}

export interface RunNode {
  id: string;
  kind: 'session' | 'subagent';
  runtime: string | null;
  title: string;
  model: string | null;
  status: RunStatus;
  phase: Phase | null;
  start: number | null;
  end: number | null;
  tokens: number;
  unreported?: number;
  calls: RunCall[];
  children: RunNode[];
}

export interface RunForest {
  trees: RunNode[];
  adhoc: RunNode[];
}

interface RunStats {
  duration_ms: number;
  tokens: number;
  unreported: number;
  llm: number;
  tool: number;
  errors: number;
  running: number;
}

const SESSION_STATUS: Record<WorkbenchSession['state'], RunStatus> = {
  starting: 'running',
  running: 'running',
  waiting: 'waiting',
  idle: 'idle',
  ready: 'ready',
  merging: 'running',
  failed: 'error',
  merged: 'ok',
  discarded: 'idle',
  done: 'ok',
};

const SPAN_STATUS: Record<TraceSpan['status'], RunStatus> = {
  running: 'running',
  error: 'error',
  ok: 'ok',
  unknown: 'idle',
};

const SPAWN_TOOLS = new Set(['Task', 'Agent']);
const LIVE_PHASES = new Set<Phase>(['thinking', 'tool', 'gate', 'merging']);
const WORKING_PHASES = new Set<Phase>([...LIVE_PHASES, 'starting']);

function sessionStatus(state: WorkbenchSession['state'], phase: Phase | null): RunStatus {
  if (phase === 'waiting_approval' || phase === 'waiting_input') return 'waiting';
  if (state === 'failed') return 'error';
  if (phase !== null && WORKING_PHASES.has(phase)) return 'running';
  return SESSION_STATUS[state];
}

const byStart = (a: { start: number | null }, b: { start: number | null }) =>
  (a.start ?? Infinity) - (b.start ?? Infinity);

const spawns = (span: TraceSpan) => span.kind === 'tool' && SPAWN_TOOLS.has(span.name);

function ownerOf(span: TraceSpan, byId: ReadonlyMap<string, TraceSpan>): TraceSpan | null {
  const seen = new Set([span.id]);
  let owner: TraceSpan | null = null;
  for (let id = span.parent; id !== null;) {
    if (seen.has(id)) return null;
    seen.add(id);
    const up = byId.get(id);
    if (!up) break;
    if (owner === null && (up.kind === 'subagent' || spawns(up))) owner = up;
    id = up.parent;
  }
  return owner;
}

export function sessionNode(
  head: Omit<RunNode, 'tokens' | 'calls' | 'children'>,
  spans: readonly TraceSpan[],
  started: RunNode[],
): RunNode {
  const root: RunNode = { ...head, tokens: 0, calls: [], children: [] };
  const byId = new Map(spans.map((span) => [span.id, span]));
  const subagents = new Map<string, RunNode>();
  const nodeOf = (span: TraceSpan) => {
    let node = subagents.get(span.id);
    if (!node) {
      node = {
        id: span.id,
        kind: 'subagent',
        runtime: null,
        title: span.name,
        model: null,
        status: SPAN_STATUS[span.status],
        phase: null,
        start: span.start,
        end: span.end,
        tokens: 0,
        calls: [],
        children: [],
      };
      subagents.set(span.id, node);
    }
    return node;
  };
  const turns: TraceSpan[] = [];
  const called = new Map<string, number>();
  for (const span of spans) {
    if (span.kind === 'turn') {
      turns.push(span);
      continue;
    }
    const owner = ownerOf(span, byId);
    const holder = owner ? nodeOf(owner) : root;
    if (span.kind === 'subagent' || spawns(span)) {
      holder.children.push(nodeOf(span));
      continue;
    }
    const tokens = (span.tokens?.input ?? 0) + (span.tokens?.output ?? 0);
    called.set(span.turn, (called.get(span.turn) ?? 0) + tokens);
    holder.calls.push({
      id: span.id,
      kind: span.kind,
      name: span.name,
      status: span.status,
      start: span.start,
      end: span.end,
      tokens,
    });
  }
  for (const node of [root, ...subagents.values()]) {
    node.calls.sort(byStart);
    node.children.sort(byStart);
    node.tokens = node.calls.reduce((sum, call) => sum + call.tokens, 0);
  }
  const own: TraceSpan[] = [];
  for (const turn of turns) {
    const owner = ownerOf(turn, byId);
    if (!owner) own.push(turn);
    const usage = (turn.tokens?.input ?? 0) + (turn.tokens?.output ?? 0);
    const holder = owner ? nodeOf(owner) : root;
    holder.tokens += Math.max(0, usage - (called.get(turn.id) ?? 0));
    if (!turn.tokens && !called.get(turn.id) && turn.end !== null && turn.status !== 'running')
      holder.unreported = (holder.unreported ?? 0) + 1;
  }
  root.children = [...started, ...root.children];
  const timed = [...root.calls, ...own];
  const starts = timed.flatMap((item) => (item.start === null ? [] : [item.start]));
  const lasts = timed.flatMap((item) => {
    const last = item.end ?? item.start;
    return last === null ? [] : [last];
  });
  const running =
    root.status === 'running' ||
    root.status === 'waiting' ||
    root.children.some((child) => child.status === 'running');
  root.start ??= starts.length === 0 ? null : starts.reduce((a, b) => Math.min(a, b));
  root.end ??= running || lasts.length === 0 ? null : lasts.reduce((a, b) => Math.max(a, b));
  return root;
}

function newest(node: RunNode): number {
  return node.children.reduce(
    (at, child) => Math.max(at, newest(child)),
    Math.max(node.start ?? -Infinity, node.end ?? -Infinity),
  );
}

export type RunSession = Pick<
  WorkbenchSession,
  'id' | 'title' | 'created_at' | 'baseline_started_at' | 'runtime' | 'model' | 'state' | 'run'
>;

export function runForest(
  sessions: readonly RunSession[],
  parents: ReadonlyMap<string, string>,
  spans: ReadonlyMap<string, readonly TraceSpan[]>,
): RunForest {
  const listed = new Set(sessions.map((session) => session.id));
  const parentOf = (id: string) => {
    const parent = parents.get(id);
    return parent !== undefined && listed.has(parent) ? parent : null;
  };
  const nodeOf = (session: RunSession): RunNode => {
    const phase = session.run?.phase ?? null;
    const node = sessionNode(
      {
        id: session.id,
        kind: 'session',
        runtime: session.runtime,
        title: listedTitle(session),
        model: session.model,
        status: sessionStatus(session.state, phase),
        phase,
        start: null,
        end: null,
      },
      spans.get(session.id) ?? [],
      sessions.filter((child) => parentOf(child.id) === session.id).map(nodeOf),
    );
    if (node.status === 'running' || node.status === 'waiting')
      node.start ??= Date.parse(session.created_at);
    return node;
  };
  const trees = sessions
    .filter((session) => parentOf(session.id) === null)
    .map((session) => {
      const node = nodeOf(session);
      return { node, at: newest(node) };
    });
  trees.sort((a, b) => (a.at === b.at ? 0 : b.at - a.at));
  return { trees: trees.map(({ node }) => node), adhoc: [] };
}

function* walk(nodes: readonly RunNode[]): Generator<RunNode> {
  for (const node of nodes) {
    yield node;
    yield* walk(node.children);
  }
}

export function runStats(nodes: readonly RunNode[], now: number): RunStats {
  const stats: RunStats = {
    duration_ms: 0,
    tokens: 0,
    unreported: 0,
    llm: 0,
    tool: 0,
    errors: 0,
    running: 0,
  };
  let start = Infinity;
  let end = -Infinity;
  for (const node of walk(nodes)) {
    if (node.start !== null) start = Math.min(start, node.start);
    const last = node.end ?? (node.status === 'running' || node.status === 'waiting' ? now : null);
    if (last !== null) end = Math.max(end, last);
    stats.tokens += node.tokens;
    stats.unreported += node.unreported ?? 0;
    if (node.kind === 'subagent') stats.tool += 1;
    if (node.status === 'error') stats.errors += 1;
    if (node.status === 'running') stats.running += 1;
    for (const call of node.calls) {
      if (call.kind === 'llm') stats.llm += 1;
      if (call.kind === 'tool') stats.tool += 1;
      if (call.status === 'error') stats.errors += 1;
    }
  }
  if (start !== Infinity && end !== -Infinity) stats.duration_ms = end - start;
  return stats;
}

export function isLive(forest: RunForest): boolean {
  for (const node of walk([...forest.trees, ...forest.adhoc])) {
    if (node.status === 'running' || (node.phase !== null && LIVE_PHASES.has(node.phase))) {
      return true;
    }
  }
  return false;
}
