import { RuntimeGlyph, runtimeName } from '../../components/RuntimeGlyph';
import { useGateHistory, useReviewMetrics } from '../../data/quality';
import { t } from '../../i18n';
import { useShell } from '../../store';
import { GateTracker } from '../sessions/GateTracker';
import { gateQuality, reviewMatrix, type MatrixKey } from './quality-model';
import './quality-strip.css';

const percent = (share: number | null) => (share === null ? '—' : `${Math.round(share * 100)}%`);

const outcomeName = (key: MatrixKey) =>
  ({
    unresolved: () => t({ id: 'changes.quality.unresolved', defaultMessage: 'Unresolved' }),
    adopted: () => t({ id: 'changes.quality.adopted', defaultMessage: 'Adopted' }),
    dismissed: () => t({ id: 'changes.quality.dismissed', defaultMessage: 'Dismissed' }),
    invalid: () => t({ id: 'changes.quality.invalid', defaultMessage: 'Invalid' }),
  })[key]();

export function QualityStrip({
  projectId,
  onOpenLanding,
  landingIds,
}: {
  projectId: string | null;
  onOpenLanding: (landingId: string) => void;
  landingIds: ReadonlySet<string>;
}) {
  const history = useGateHistory(projectId);
  const metrics = useReviewMetrics(projectId);
  const openSession = useShell((s) => s.openSession);
  const runs = history.read?.runs ?? null;
  const quality = runs && gateQuality(runs);
  const matrix = metrics.read && reviewMatrix(metrics.read);
  const firstPass = quality?.firstPass;
  const firstPassName = t({
    id: 'changes.quality.firstPass',
    defaultMessage: 'Gates passed first time',
  });
  const flakyName = t({ id: 'changes.quality.flaky', defaultMessage: 'Flaky steps' });
  const historyName = t({ id: 'changes.quality.history', defaultMessage: 'Gate history' });
  const adoptionName = t({
    id: 'changes.quality.adoption',
    defaultMessage: 'Adoption by reviewer',
  });
  return (
    <section
      className="cq"
      aria-label={t({ id: 'changes.quality.label', defaultMessage: 'Quality' })}
      aria-busy={history.loading || metrics.loading || undefined}
    >
      <div className="cq-part" role="group" aria-label={firstPassName}>
        <span className="cq-k">{firstPassName}</span>
        <span className="cq-v">
          <b>{percent(firstPass?.total ? firstPass.passed / firstPass.total : null)}</b>
          {firstPass && firstPass.total > 0 && (
            <span className="cq-n">
              {t(
                {
                  id: 'changes.quality.firstPassCount',
                  defaultMessage: '{passed} of {total}',
                },
                { passed: firstPass.passed, total: firstPass.total },
              )}
            </span>
          )}
        </span>
      </div>
      <div className="cq-part" role="group" aria-label={flakyName}>
        <span className="cq-k">{flakyName}</span>
        <span className="cq-v">
          <b>{quality ? quality.flaky.length : '—'}</b>
          {quality && quality.flaky.length > 0 && (
            <ul className="cq-flaky">
              {quality.flaky.map((step) => (
                <li key={step.key} className="chip mono">
                  {step.name}
                </li>
              ))}
            </ul>
          )}
        </span>
      </div>
      {runs && runs.length > 0 && (
        <div className="cq-part cq-hist" role="group" aria-label={historyName}>
          <span className="cq-k">{historyName}</span>
          <GateTracker
            runs={runs}
            openable={(column) => !column.landing_id || landingIds.has(column.landing_id)}
            onRun={(column) => {
              if (column.landing_id) onOpenLanding(column.landing_id);
              else if (column.session_id) openSession(column.session_id, 'checks', column.run_id);
            }}
          />
        </div>
      )}
      <div className="cq-part cq-adopt" role="group" aria-label={adoptionName}>
        {matrix && matrix.length > 0 ? (
          <div className="cq-mx" role="table" aria-label={adoptionName}>
            <div className="cq-mxr cq-mxh" role="row">
              <span role="columnheader">
                {t({ id: 'changes.quality.reviewer', defaultMessage: 'Reviewer' })}
              </span>
              {matrix[0]!.cells.map((c) => (
                <span key={c.key} role="columnheader">
                  <i className="cq-sw" style={{ backgroundColor: c.color }} />
                  {outcomeName(c.key)}
                </span>
              ))}
              <span role="columnheader">
                {t({
                  id: 'changes.quality.adoptionRate',
                  defaultMessage: 'Adoption rate',
                })}
              </span>
            </div>
            {matrix.map((row) => {
              const name = runtimeName(row.runtime);
              return (
                <div
                  key={row.runtime}
                  className="cq-mxr"
                  role="row"
                  aria-label={t(
                    {
                      id: 'changes.quality.outcomes',
                      defaultMessage:
                        '{runtime}: {findings, plural, one {# finding} other {# findings}}, {adopted} adopted, {dismissed} dismissed, {unresolved} unresolved, {invalid} invalid',
                    },
                    {
                      runtime: name,
                      findings: row.findings,
                      ...Object.fromEntries(row.cells.map((c) => [c.key, c.count])),
                    },
                  )}
                >
                  <span className="cq-rt" role="rowheader">
                    <span className="cq-glyph" aria-hidden>
                      <RuntimeGlyph runtime={row.runtime} />
                    </span>
                    {name}
                  </span>
                  {row.cells.map((c) => (
                    <span
                      key={c.key}
                      className="cq-mxc"
                      role="cell"
                      aria-label={t(
                        {
                          id: 'changes.quality.cell',
                          defaultMessage: '{runtime} {outcome} {count}',
                        },
                        { runtime: name, outcome: outcomeName(c.key), count: c.count },
                      )}
                    >
                      <span className="cq-mxt">
                        <i style={{ width: `${c.share * 100}%`, backgroundColor: c.color }} />
                      </span>
                      <span className="cq-mxn">{c.count}</span>
                    </span>
                  ))}
                  <b role="cell">{percent(row.adoption)}</b>
                </div>
              );
            })}
          </div>
        ) : (
          <>
            <span className="cq-k">{adoptionName}</span>
            <span className="cq-v">
              <b>—</b>
            </span>
          </>
        )}
      </div>
    </section>
  );
}
