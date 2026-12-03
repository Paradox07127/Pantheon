import type { Approval, BackgroundTask } from '@pantheon/domain';
import type { ControlContext } from './context.js';
import { sessionTasks } from './session-tasks.js';

export const QUIET_MS = 2 * 60_000;
export const STALL_MS = 10 * 60_000;
export const HUNG_CALL_MS = 3 * STALL_MS;

export const PROGRESS_KINDS = [
  'turn.running',
  'turn.completed',
  'turn.failed',
  'turn.cancelled',
  'agent.tool.completed',
  'session.gate_checked',
  'session.merged',
];

type Call = Record<string, unknown>;

export interface TurnActivity {
  started_at: number;
  acted_at: number;
  open_call?: { at: number; name: string; input?: unknown };
  tool_ended_at?: number;
  streamed_at?: number;
  background?: true;
  asking?: true;
  answered_at?: number;
  completed: { ok: unknown; call?: Call; sequence?: number }[];
}

export function turnReply(ctx: ControlContext, sessionId: string, turnId: string): string {
  const rows = ctx.store.db
    .prepare(
      "SELECT kind, payload ->> '$.text' AS text FROM events WHERE aggregate_id=? AND kind IN ('agent.message.delta', 'agent.tool.started') AND payload ->> '$.turn_id'=? ORDER BY sequence",
    )
    .all(sessionId, turnId) as { kind: string; text: string | null }[];
  let reply = '';
  for (const row of rows) reply = row.kind === 'agent.tool.started' ? '' : reply + (row.text ?? '');
  return reply.trim();
}

export function turnActivity(
  ctx: ControlContext,
  sessionId: string,
  turnId: string,
): TurnActivity | undefined {
  const started = ctx.store.db
    .prepare(
      "SELECT sequence, created_at FROM events WHERE aggregate_id=? AND kind='turn.running' ORDER BY sequence DESC LIMIT 1",
    )
    .get(turnId) as { sequence: number; created_at: number } | undefined;
  if (!started) return;
  const rows = ctx.store.db
    .prepare(
      `SELECT sequence, kind, created_at, payload FROM events WHERE aggregate_id=? AND sequence>? AND kind IN (${PROGRESS_KINDS.map(() => '?').join(',')}, 'agent.tool.started') ORDER BY sequence`,
    )
    .all(sessionId, started.sequence, ...PROGRESS_KINDS) as {
    sequence: number;
    kind: string;
    created_at: number;
    payload: string;
  }[];
  const streamed = ctx.store.db
    .prepare(
      "SELECT created_at FROM events WHERE aggregate_id=? AND sequence>? AND kind='agent.message.delta' AND json_extract(payload,'$.turn_id')=? ORDER BY sequence DESC LIMIT 1",
    )
    .get(sessionId, started.sequence, turnId) as { created_at: number } | undefined;
  const calls = new Map<unknown, { at: number; payload: Call; done: boolean }>();
  const activity: TurnActivity = {
    started_at: started.created_at,
    acted_at: started.created_at,
    ...(streamed ? { streamed_at: streamed.created_at } : {}),
    ...(backgroundTasks(ctx, sessionId).length ? { background: true as const } : {}),
    completed: [],
  };
  for (const row of rows) {
    const payload = JSON.parse(row.payload) as Call;
    if (row.kind.startsWith('agent.') && payload.turn_id !== turnId) continue;
    if (PROGRESS_KINDS.includes(row.kind))
      activity.acted_at = Math.max(activity.acted_at, row.created_at);
    if (row.kind === 'agent.tool.started')
      calls.set(payload.tool_call_id, { at: row.created_at, payload, done: false });
    else if (row.kind === 'agent.tool.completed') {
      const call = calls.get(payload.tool_call_id);
      if (call) call.done = true;
      activity.completed.push({ ok: payload.ok, call: call?.payload, sequence: row.sequence });
      activity.tool_ended_at = row.created_at;
    }
  }
  for (const approval of ctx.store.list<Approval>('approvals'))
    if (approval.kind === 'permission' && approval.session_id === sessionId)
      if (approval.state === 'pending') activity.asking = true;
      else if (approval.resolved_at)
        activity.answered_at = Math.max(activity.answered_at ?? 0, approval.resolved_at);
  const open = [...calls.values()].filter((call) => !call.done).at(-1);
  if (open)
    activity.open_call = {
      at: open.at,
      name: (open.payload.name as string | undefined) ?? '',
      input: open.payload.input,
    };
  return activity;
}

export const quiet = (activity: TurnActivity, now: number): boolean =>
  !activity.open_call && now - activity.acted_at > QUIET_MS;

export const stalled = (activity: TurnActivity, now: number): boolean =>
  !activity.asking &&
  (activity.open_call
    ? now - Math.max(activity.open_call.at, activity.answered_at ?? 0) > HUNG_CALL_MS
    : !activity.background &&
      now - Math.max(activity.acted_at, activity.streamed_at ?? 0, activity.answered_at ?? 0) >
        STALL_MS);

export const backgroundTasks = (ctx: ControlContext, sessionId: string): BackgroundTask[] =>
  sessionTasks(ctx, sessionId)
    .tasks.filter((task) => task.background && task.state === 'running')
    .map(({ id, kind, description, started_at }) => ({
      id,
      kind: kind === 'workflow' ? 'other' : kind,
      description,
      started_at,
    }));

export const longBackground = (ctx: ControlContext, sessionId: string): BackgroundTask[] =>
  backgroundTasks(ctx, sessionId).filter(
    (task) => ctx.store.now() - task.started_at >= HUNG_CALL_MS,
  );
