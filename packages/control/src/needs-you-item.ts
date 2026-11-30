import {
  DomainError,
  type Approval,
  type NeedsYouItem,
  type Principal,
  type Session,
  type SessionTurn,
} from '@pantheon/domain';
import type { ControlContext } from './context.js';

const MERGE_STUCK_MS = 30 * 60_000;
const MERGE_PROGRESS = ['session.merge_started', 'session.gate_started', 'session.gate_checked'];

export const STOP_UNCONFIRMED_MS = 2 * 60_000;

export type SessionAttention =
  | 'merge_stuck'
  | 'workspace_reconciling'
  | 'stop_unconfirmed'
  | 'usage_limit_reached'
  | 'session_turn_stalled'
  | 'background_task_long';

export const NEXT_STEP: Record<SessionAttention, string> = {
  merge_stuck: 'The user checks the stuck merge and cancels it if needed.',
  stop_unconfirmed:
    "The session's process has not confirmed it stopped; the user confirms the process stopped, or retries the stop.",
  workspace_reconciling:
    'A daemon restart interrupted the workspace setup, so whether its Git processes stopped is unknown; the user reconciles: once no Git process is still running in the workspace, discard this session.',
  usage_limit_reached:
    'Continue the session after the limit resets, or fork it to another runtime.',
  session_turn_stalled: 'Open the session to see where it stopped.',
  background_task_long:
    'A background command or agent of the session has run for 30 minutes; the user stops it, or waits for it to end.',
};

export function latestEvent(
  ctx: ControlContext,
  aggregateId: string,
  kind: string,
): { sequence: number; created_at: number; payload: string } | undefined {
  return ctx.store
    .statement(
      'SELECT sequence, created_at, payload FROM events WHERE aggregate_id=? AND kind=? ORDER BY sequence DESC LIMIT 1',
    )
    .get(aggregateId, kind) as
    { sequence: number; created_at: number; payload: string } | undefined;
}

export function stuckMerge(
  ctx: ControlContext,
  session: Session,
): { sequence: number; created_at: number } | undefined {
  if (session.merge?.state !== 'running') return;
  const progress = ctx.store.db
    .prepare(
      `SELECT sequence, created_at FROM events WHERE aggregate_id=? AND kind IN (${MERGE_PROGRESS.map(() => '?').join(',')}) ORDER BY sequence DESC LIMIT 1`,
    )
    .get(session.id, ...MERGE_PROGRESS) as { sequence: number; created_at: number } | undefined;
  return progress && ctx.store.now() - progress.created_at > MERGE_STUCK_MS ? progress : undefined;
}

export function ran(ctx: ControlContext, turn: SessionTurn): boolean {
  return latestEvent(ctx, turn.id, 'turn.running') !== undefined;
}

export function executed(ctx: ControlContext, turn: SessionTurn): boolean {
  return turn.kind !== 'steer' || ran(ctx, turn);
}

export function latestExecuted(ctx: ControlContext, turns: SessionTurn[]): SessionTurn | undefined {
  return turns.findLast((turn) => executed(ctx, turn));
}

export function action(command: string, check: () => void): NeedsYouItem['actions'][number] {
  try {
    check();
    return { command, allowed: true };
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    return { command, allowed: false, disabled_reason: error.code };
  }
}

export function lostRequestOpen(ctx: ControlContext, approval: Approval): boolean {
  const session = ctx.store.get<Session>('sessions', approval.session_id ?? '');
  if (!approval.turn_id || !session || session.archived_at || session.outcome) return false;
  const turns = ctx.store
    .list<SessionTurn>('session_turns')
    .filter((turn) => turn.session_id === session.id);
  return !turns
    .slice(turns.findIndex((turn) => turn.id === approval.turn_id) + 1)
    .some((turn) => turn.state !== 'queued' && turn.state !== 'cancelled' && executed(ctx, turn));
}

export interface NeedsYouScope {
  principal: Principal;
  projectId: string | undefined;
  removed: Set<string>;
  listedProject: (id: string) => boolean;
}

export type NeedsYouDraft = NeedsYouItem;
