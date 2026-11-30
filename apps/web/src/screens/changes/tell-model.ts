import type { Session } from '@pantheon/domain';
import type { ChangeRow } from '@pantheon/protocol';
import { composeState } from '../../data/transcript';
import { t } from '../../i18n';
import { messageCommand } from '../sessions/thread-model';

interface TellState {
  type: 'session.send' | 'session.steer';
  enabled: boolean;
  reason: string | null;
}

export function tellState(session: Session | undefined): TellState {
  if (!session)
    return {
      type: 'session.send',
      enabled: false,
      reason: t({ id: 'changes.tell.gone', defaultMessage: 'The session is gone' }),
    };
  const type = messageCommand(session.state);
  const state = composeState(session)[type === 'session.steer' ? 'steer' : 'send'];
  return { type, enabled: state.enabled, reason: state.reason };
}

export function tellDraft(row: Pick<ChangeRow, 'title' | 'branch'>): string {
  if (row.branch)
    return t(
      { id: 'changes.tell.draftBranch', defaultMessage: 'About change “{title}” ({branch}):\n' },
      { title: row.title, branch: row.branch },
    );
  return t(
    { id: 'changes.tell.draft', defaultMessage: 'About change “{title}”:\n' },
    { title: row.title },
  );
}
