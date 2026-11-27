import type { Approval, Principal, Session } from '@pantheon/domain';
import type { DecisionForUser, DecisionsForUser } from '@pantheon/protocol';
import { truncateApprovalInput } from './approvals.js';
import { projectAccess, type ControlContext } from './context.js';

/** Project decisions and commands sessions ran as the user, newest first from the inclusive since time. */
export function decisionsForUser(
  ctx: ControlContext,
  principal: Principal,
  projectId: string,
  since?: number,
): DecisionsForUser {
  projectAccess(ctx, principal, projectId, 'project.decisions');
  const events = ctx.store.kindEventsSince(
    projectId,
    [
      'approval.approved',
      'approval.rejected',
      'approval.refused',
      'approval.resolved',
      'session.main_agent_decided',
      'session.ran_as_user',
    ],
    since ?? 0,
  );
  // Tool input can hold secrets, and a stored rule can be a whole command line.
  const personal = principal.role === 'personal';
  const seen = new Set<string>();
  // Events run newest first, so the first event of a request is the one that stands.
  const items = [...events].reverse().flatMap((event): DecisionForUser[] => {
    if (event.kind === 'session.ran_as_user') {
      const { command_type } = event.payload as { command_type: string };
      return [
        {
          kind: 'ran_as_user',
          at: event.created_at,
          event_id: event.event_id,
          session_id: event.aggregate_id,
          command_type,
        },
      ];
    }
    if (event.kind === 'session.main_agent_decided') {
      const decided = event.payload as Pick<
        Extract<DecisionForUser, { kind: 'main_agent_action' }>,
        'action' | 'main_agent_session_id' | 'reason'
      >;
      return [
        {
          kind: 'main_agent_action',
          at: event.created_at,
          event_id: event.event_id,
          ...(ctx.store.get<Session>('sessions', event.aggregate_id)
            ? { session_id: event.aggregate_id }
            : {}),
          action: decided.action,
          main_agent_session_id: decided.main_agent_session_id,
          ...(!personal && decided.reason !== undefined ? { reason: decided.reason } : {}),
        },
      ];
    }
    const answered = event.payload as Omit<Approval, 'input_summary' | 'command'>;
    // A delivered answer changes nothing; a refusal or a withdrawal leaves no decision standing.
    if (event.kind === 'approval.resolved' && answered.state !== 'void') return [];
    if (seen.has(event.aggregate_id)) return [];
    seen.add(event.aggregate_id);
    if (event.kind === 'approval.refused' || event.kind === 'approval.resolved') return [];
    const byRule = event.kind === 'approval.approved' && !!answered.answered_by_rule;
    // A decline with a reason is the daemon's, for a session that went away before delivery.
    const byMainAgent =
      !!answered.conductor_reason &&
      !!answered.decided_by?.startsWith('session:') &&
      !answered.reason;
    if (!byRule && !byMainAgent) return [];
    // The event payload leaves out the input summary; the row is gone once its session was deleted.
    const approval = ctx.store.get<Approval>('approvals', event.aggregate_id);
    if (byRule)
      return [
        {
          kind: 'prompt_by_rule',
          at: event.created_at,
          approval_id: event.aggregate_id,
          session_id: approval?.session_id,
          tool: approval?.tool,
          ...(personal
            ? {}
            : { input_summary: approval?.input_summary, rule: answered.answered_by_rule }),
        },
      ];
    // The main agent's answer leaves with its session.
    if (!approval) return [];
    const summary = approval.command
      ? truncateApprovalInput(approval.command)
      : approval.input_summary;
    const questions = approval.questions?.map((each) => each.question).join('; ');
    return [
      {
        kind: 'answered_by_main_agent',
        at: event.created_at,
        approval_id: approval.id,
        session_id: approval.session_id,
        tool: approval.tool,
        decision: event.kind === 'approval.approved' ? 'approve' : 'reject',
        main_agent_session_id: answered.decided_by!.slice('session:'.length),
        ...(personal
          ? {}
          : {
              reason: answered.conductor_reason,
              ...(summary ? { input_summary: summary } : {}),
              ...(questions ? { question: questions } : {}),
              ...(answered.answers ? { answers: answered.answers } : {}),
            }),
      },
    ];
  });
  return { items };
}
