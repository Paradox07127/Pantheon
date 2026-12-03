import type { NeedsYouItem } from '@pantheon/domain';
import type { CommandType } from '@pantheon/protocol';
import { t } from '../i18n';
import type { SnapshotSession } from '../lib/snapshot-types';
import { reasonText } from '../lib/daemon-text';

/* Needs-you strip */

export type NeedActionKey =
  | 'approve'
  | 'approve_session'
  | 'reject'
  | 'answer'
  | 'reply'
  | 'merge'
  | 'merge_anyway'
  | 'merge_shared'
  | 'gates'
  | 'continue'
  | 'stop_background'
  | 'usage'
  | 'read_delivery'
  | 'accept_milestone'
  | 'open';

export interface NeedAction {
  key: NeedActionKey;
  label: string;
  /** Why the button is off; null while it can be pressed. */
  reason: string | null;
}

function offReason(
  item: NeedsYouItem,
  command: string,
  decision?: 'approve' | 'reject',
): string | null {
  const action = item.actions.find(
    (a) => a.command === command && (!decision || a.decision === decision),
  );
  if (!action || action.allowed || action.disabled_reason === 'shared_paths') return null;
  return action.disabled_reason
    ? reasonText(action.disabled_reason)
    : t({ id: 'board.needs.noReason', defaultMessage: 'The backend gave no reason' });
}

const asksQuestion = (item: NeedsYouItem) => item.binding?.action === 'AskUserQuestion';

export interface SharedRefusal {
  key: NeedActionKey;
  paths: string[];
}

/**
 * The inline buttons of one needs-you item, in the order they show; `shared` is the merge that
 * other sessions' changes to the same files refused.
 */
export function needActions(
  item: NeedsYouItem,
  session?: SnapshotSession,
  shared?: SharedRefusal,
): NeedAction[] {
  const open: NeedAction = {
    key: 'open',
    label: t({ id: 'board.needs.actions.open', defaultMessage: 'Open session' }),
    reason: null,
  };
  if (item.kind === 'delivery_attention' && item.delivery_id) {
    const actions: NeedAction[] = [
      {
        key: 'open',
        label: t({ id: 'project.watch.openDelivery', defaultMessage: 'Open delivery' }),
        reason: null,
      },
    ];
    if (item.actions.some((a) => a.command === 'delivery.attention.read'))
      actions.push({
        key: 'read_delivery',
        label: t({ id: 'project.watch.markRead', defaultMessage: 'Mark as read' }),
        reason: offReason(item, 'delivery.attention.read'),
      });
    return actions;
  }
  if (item.kind === 'permission') {
    // A voided request or an undelivered answer takes no answer here.
    if (!item.actions.length) return [open];
    if (asksQuestion(item)) {
      if (!item.questions?.length)
        return [
          {
            key: 'answer',
            label: t({ id: 'board.needs.actions.answer', defaultMessage: 'Answer' }),
            reason: null,
          },
        ];
      const reason = offReason(item, 'approval.respond');
      return [
        {
          key: 'reply',
          label: t({ id: 'board.needs.actions.reply', defaultMessage: 'Reply' }),
          reason,
        },
        {
          key: 'reject',
          label: t({ id: 'board.needs.actions.reject', defaultMessage: 'Deny' }),
          reason,
        },
        open,
      ];
    }
    // Nothing is allowed here without the input it is asked for.
    if (!item.binding?.input_summary) return [open];
    const reason = offReason(item, 'approval.respond');
    return [
      {
        key: 'approve',
        label: t({ id: 'board.needs.actions.approve', defaultMessage: 'Allow once' }),
        reason,
      },
      // The backend refuses an allow for the session without a rule to keep.
      ...(item.binding.rule
        ? [
            {
              key: 'approve_session' as const,
              label: t({
                id: 'board.needs.actions.approveSession',
                defaultMessage: 'Allow for this session',
              }),
              reason,
            },
          ]
        : []),
      {
        key: 'reject',
        label: t({ id: 'board.needs.actions.reject', defaultMessage: 'Deny' }),
        reason,
      },
    ];
  }
  if (item.kind === 'session.merge_blocked' || item.kind === 'session.gate_failed')
    return [
      shared
        ? {
            key: 'merge_shared' as const,
            label: t({ id: 'board.needs.actions.mergeAnyway', defaultMessage: 'Land anyway' }),
            reason: offReason(item, 'session.merge'),
          }
        : {
            key: 'merge' as const,
            label: t({ id: 'board.needs.actions.merge', defaultMessage: 'Retry merge' }),
            reason: offReason(item, 'session.merge'),
          },
      ...(!shared &&
      (session?.merge?.reason === 'gate_files_changed' ||
        session?.merge?.reason?.startsWith('tests_dropped:'))
        ? [
            {
              key: 'merge_anyway' as const,
              label: t({ id: 'board.needs.actions.mergeAnyway', defaultMessage: 'Land anyway' }),
              reason: offReason(item, 'session.merge'),
            },
          ]
        : []),
      ...(item.kind === 'session.gate_failed'
        ? [
            {
              key: 'gates' as const,
              label: t({ id: 'board.needs.actions.gates', defaultMessage: 'Rerun gates' }),
              reason: offReason(item, 'session.gates.run'),
            },
          ]
        : []),
      open,
    ];
  if (item.kind === 'setting.proposed')
    return [
      {
        key: 'approve',
        label: t({ id: 'board.needs.actions.approveSetting', defaultMessage: 'Approve' }),
        reason: offReason(item, 'setting.proposal.respond', 'approve'),
      },
      {
        key: 'reject',
        label: t({ id: 'board.needs.actions.rejectSetting', defaultMessage: 'Reject' }),
        reason: offReason(item, 'setting.proposal.respond', 'reject'),
      },
      open,
    ];
  if (item.kind === 'milestone_accept')
    return [
      {
        key: 'accept_milestone',
        label: t({ id: 'board.needs.actions.acceptMilestone', defaultMessage: 'Accept' }),
        reason: offReason(item, 'project.plan.milestone.accept'),
      },
    ];
  if (item.kind === 'project.over_budget')
    return [
      {
        key: 'usage',
        label: t({
          id: 'board.needs.actions.projectSettings',
          defaultMessage: 'Open project settings',
        }),
        reason: null,
      },
    ];
  const has = (command: string) => item.actions.some((a) => a.command === command);
  return [
    ...(item.background && has('session.background.stop')
      ? [
          {
            key: 'stop_background' as const,
            label: t({
              id: 'board.needs.actions.stopBackground',
              defaultMessage: 'Stop background task',
            }),
            reason: offReason(item, 'session.background.stop'),
          },
        ]
      : []),
    ...(has('session.send')
      ? [
          {
            key: 'continue' as const,
            label: t({ id: 'board.needs.actions.continue', defaultMessage: 'Continue' }),
            reason: offReason(item, 'session.send'),
          },
        ]
      : []),
    open,
  ];
}

/** The message a continue button sends. */
const CONTINUE_INPUT = 'Continue where you left off.';

/**
 * The command an action sends, at its expected revision; null for actions that only open a session.
 * `shared` is the merge action a landing anyway repeats.
 */
export function needCommand(
  item: NeedsYouItem,
  key: NeedActionKey,
  extra: { answers?: Record<string, string>; shared?: SharedRefusal } = {},
): { type: CommandType; input: Record<string, unknown>; revision: number | null } | null {
  if (
    key === 'read_delivery' &&
    item.kind === 'delivery_attention' &&
    item.delivery_id &&
    item.actions.some((a) => a.command === 'delivery.attention.read' && a.allowed)
  )
    return {
      type: 'delivery.attention.read',
      input: {
        project_id: item.project_id,
        delivery_id: item.delivery_id,
        attention_id: item.source.id,
      },
      revision: item.source.revision,
    };
  if (key === 'accept_milestone' && item.milestone)
    return {
      type: 'project.plan.milestone.accept',
      input: { project_id: item.project_id, milestone_id: item.milestone.id },
      revision: item.source.revision,
    };
  const sessionId = needSession(item);
  if (key === 'merge' || key === 'merge_anyway' || key === 'merge_shared')
    return {
      type: 'session.merge',
      input: {
        session_id: sessionId,
        ...(key === 'merge_anyway' ||
        (key === 'merge_shared' && extra.shared?.key === 'merge_anyway')
          ? { allow_gate_change: true }
          : {}),
        ...(key === 'merge_shared' && extra.shared
          ? { allow_shared_paths: extra.shared.paths }
          : {}),
      },
      revision: item.source.revision,
    };
  if (key === 'gates')
    return {
      type: 'session.gates.run',
      input: { session_id: sessionId },
      revision: item.source.revision,
    };
  if (key === 'continue')
    return {
      type: 'session.send',
      input: { session_id: sessionId, input: CONTINUE_INPUT },
      revision: item.source.revision,
    };
  if (key === 'stop_background' && item.background)
    return {
      type: 'session.background.stop',
      input: { session_id: sessionId, background_id: item.background.id },
      revision: null,
    };
  if (item.kind === 'setting.proposed' && (key === 'approve' || key === 'reject'))
    return {
      type: 'setting.proposal.respond',
      input: { proposal_id: item.source.id, decision: key },
      revision: item.source.revision,
    };
  if (key === 'approve' || key === 'approve_session' || key === 'reject')
    return {
      type: 'approval.respond',
      input: { approval_id: item.source.id, decision: key },
      revision: item.source.revision,
    };
  if (key === 'reply')
    return {
      type: 'approval.respond',
      input: { approval_id: item.source.id, decision: 'approve', answers: extra.answers ?? {} },
      revision: item.source.revision,
    };
  return null;
}

/** The session the item is about. */
const needSession = (item: Pick<NeedsYouItem, 'source' | 'session_id'>): string | null =>
  item.source.table === 'sessions' ? item.source.id : (item.session_id ?? null);
