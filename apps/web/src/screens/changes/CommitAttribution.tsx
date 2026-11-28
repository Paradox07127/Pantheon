import type { RepoCommit, WorkbenchSession } from '@pantheon/protocol';
import { Clip } from '../../components/Clip';
import { SessionStateIcon } from '../../components/SessionStateIcon';
import { t } from '../../i18n';
import { useShell } from '../../store';
import { sessionRow } from '../sessions/session-groups';

export const landingText = () =>
  t({ id: 'changes.commits.branchLanding', defaultMessage: 'Branch landing' });

/** Which session or branch landing brought a commit in; nothing when neither did. */
export function CommitAttribution({
  commit,
  sessions,
  place,
}: {
  commit: Pick<RepoCommit, 'session_id' | 'landing_id'>;
  sessions: readonly WorkbenchSession[] | null;
  place: 'list' | 'card';
}) {
  const session = commit.session_id ? sessions?.find((s) => s.id === commit.session_id) : undefined;
  return (
    <>
      {session && (
        <button
          type="button"
          className="chc-ses"
          onClick={(e) => {
            // The row would pick this commit.
            e.stopPropagation();
            useShell.getState().openSession(session.id);
          }}
        >
          <SessionStateIcon session={session} place={place} />
          <Clip text={sessionRow(session).title} />
        </button>
      )}
      {commit.session_id && sessions && !session && (
        <span className="chip">
          {t({ id: 'changes.commits.deletedSession', defaultMessage: 'Deleted session' })}
        </span>
      )}
      {commit.landing_id && <span className="chip">{landingText()}</span>}
    </>
  );
}
