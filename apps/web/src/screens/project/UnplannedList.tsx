import type { ChangeRow, ProjectOverlap, WorkbenchSession } from '@pantheon/protocol';
import { Clip } from '../../components/Clip';
import { DiffCounts } from '../../components/DiffCounts';
import { GateMark, StateGlyph } from '../../components/SessionStateIcon';
import { changeSessionId } from '../../data/changes';
import { t } from '../../i18n';
import { useShell } from '../../store';
import { gateText, rejectionText, RowMark, STATUS_GLYPH } from '../changes/ChangesScreen';
import { overlapText, overlapsOf } from './project-model';

export function ChangeLine({ row, shared = null }: { row: ChangeRow; shared?: string | null }) {
  const sessionId = changeSessionId(row);
  const rejection = row.review?.rejection;
  const body = (
    <>
      <StateGlyph name={STATUS_GLYPH[row.status]} />
      <span className="pj-t">
        <Clip text={row.title} />
        {shared && (
          <span className="pj-why">
            <Clip text={shared} />
          </span>
        )}
      </span>
      <span className="pj-facts">
        <RowMark row={row} />
        {row.changes && (row.changes.additions > 0 || row.changes.deletions > 0) && (
          <span className="pj-diff">
            <DiffCounts additions={row.changes.additions} deletions={row.changes.deletions} />
          </span>
        )}
        {row.gate.state !== 'none' && (
          <span className="pj-gate">
            <GateMark state={row.gate.state} />
            <Clip text={gateText(row.gate)} />
          </span>
        )}
      </span>
    </>
  );
  return (
    <li>
      {sessionId ? (
        <button
          type="button"
          className="pj-row"
          onClick={() => useShell.getState().openSession(sessionId)}
        >
          {body}
        </button>
      ) : (
        <div className="pj-row">{body}</div>
      )}
      {rejection && (
        <details className="pj-review-rejection">
          <summary>{rejectionText(rejection.runtime)}</summary>
          <p>{rejection.summary}</p>
        </details>
      )}
    </li>
  );
}

export function UnplannedList({
  rows,
  sessions = null,
  overlap = null,
}: {
  rows: readonly ChangeRow[] | null;
  sessions?: readonly WorkbenchSession[] | null;
  overlap?: ProjectOverlap | null;
}) {
  const title = t({ id: 'project.unplanned.title', defaultMessage: 'Unplanned' });
  if (rows?.length === 0) return null;
  return (
    <section className="pj-list" aria-label={title} aria-busy={rows === null || undefined}>
      <div className="pj-lh">
        <h2 className="pj-h2">{title}</h2>
        {rows && <span className="pj-n">{rows.length}</span>}
      </div>
      {rows && rows.length > 0 && (
        <ul className="pj-rows">
          {rows.map((row) => (
            <ChangeLine
              key={row.id}
              row={row}
              shared={overlapText(overlapsOf(overlap, changeSessionId(row)), sessions)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
