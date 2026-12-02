import { useState } from 'react';
import type { ReviewExperiment, ReviewExperimentReport } from '@pantheon/domain';
import { LoadError } from '../../components/LoadError';
import { Skeleton } from '../../components/PanelBoundary';
import { runCommand } from '../../data/commands';
import { failureText } from '../../lib/daemon-text';
import { REPOSITORY_KINDS, useProjectQuery } from '../../data/project-read';
import { t } from '../../i18n';
import { numberText } from '../../lib/number-text';
import { whenText } from '../../lib/time-text';
import { useReviewStrategies } from './review-strategy-model';
import { ReviewStrategyPanel } from './ReviewStrategyPanel';
import { versionLabel } from './DeliveryContract';
import { shortSha } from '../../data/format';

const events = new Set([
  ...REPOSITORY_KINDS,
  'review_experiment.started',
  'review_experiment.stopped',
  'review.requested',
  'review.completed',
  'review.failed',
  'review.verdict_recorded',
  'session.gate_failed',
  'turn.completed',
]);
const arms = ['control', 'prior_findings'] as const;
const armLabel = (arm: (typeof arms)[number]) =>
  arm === 'control'
    ? t({ id: 'project.experiment.control', defaultMessage: 'Current review policy' })
    : t({ id: 'project.experiment.candidate', defaultMessage: 'Include prior rejection evidence' });

function ExperimentCounts({ report }: { report: ReviewExperimentReport }) {
  const metrics = [
    ['enrolled', t({ id: 'project.experiment.enrolled', defaultMessage: 'Enrolled' })],
    ['settled', t({ id: 'project.experiment.settled', defaultMessage: 'Ended' })],
    ['passed', t({ id: 'project.experiment.passed', defaultMessage: 'Passed review' })],
    ['gate_failed', t({ id: 'project.experiment.gateFailed', defaultMessage: 'Gate failed' })],
    ['landed', t({ id: 'project.experiment.landed', defaultMessage: 'Landed' })],
    [
      'measured_tokens',
      t({ id: 'project.experiment.measured', defaultMessage: 'Samples with token counts' }),
    ],
    [
      'input_tokens',
      t({ id: 'project.experiment.inputTokens', defaultMessage: 'Measured input tokens' }),
    ],
    [
      'output_tokens',
      t({ id: 'project.experiment.outputTokens', defaultMessage: 'Measured output tokens' }),
    ],
  ] as const;
  return (
    <>
      <table className="dl-experiment-table" aria-label={report.experiment.label}>
        <thead>
          <tr>
            <th scope="col">{t({ id: 'project.experiment.result', defaultMessage: 'Measure' })}</th>
            <td />
            {arms.map((arm) => (
              <th scope="col" key={arm}>
                {armLabel(arm)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {metrics.map(([field, label]) => (
            <tr key={field}>
              <th scope="row">{label}</th>
              <td className="dl-db">
                {(field === 'input_tokens' || field === 'output_tokens'
                  ? arms.every((arm) => report.arms[arm].measured_tokens)
                  : true) && (
                  <svg viewBox="0 0 100 12" preserveAspectRatio="none" aria-hidden="true">
                    <line x1="4" y1="6" x2="96" y2="6" />
                    {(() => {
                      const top = Math.max(1, ...arms.map((arm) => report.arms[arm][field]));
                      const [a, b] = arms.map((arm) => 4 + (92 * report.arms[arm][field]) / top);
                      return (
                        <>
                          <line className="dl-db-gap" x1={a} y1="6" x2={b} y2="6" />
                          <circle data-arm="control" cx={a} cy="6" r="3.5" />
                          <circle data-arm="prior_findings" cx={b} cy="6" r="3.5" />
                        </>
                      );
                    })()}
                  </svg>
                )}
              </td>
              {arms.map((arm) => (
                <td key={arm} data-arm={arm}>
                  {(field === 'input_tokens' || field === 'output_tokens') &&
                  !report.arms[arm].measured_tokens
                    ? '—'
                    : numberText(report.arms[arm][field])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {report.recent.length > 0 && (
        <details>
          <summary>
            {t(
              { id: 'project.experiment.samples', defaultMessage: 'Recent reviews ({count})' },
              { count: report.recent.length },
            )}
          </summary>
          <ul>
            {report.recent.map((r) => (
              <li key={r.review_id}>
                <span>{armLabel(r.exposure.arm)}</span>{' '}
                <code title={r.head_sha}>{shortSha(r.head_sha)}</code>{' '}
                {versionLabel(r.contract_version)}{' '}
                {t(
                  {
                    id: 'project.experiment.sampleState',
                    defaultMessage:
                      '{state, select, running {Running} passed {Passed} changes_requested {Changes requested} other {Incomplete}}',
                  },
                  { state: r.state },
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

export function ReviewExperiments({ projectId, wanted }: { projectId: string; wanted: boolean }) {
  const [open, setOpen] = useState(wanted);
  const [asked, setAsked] = useState(wanted);
  if (asked !== wanted) {
    setAsked(wanted);
    if (wanted) setOpen(true);
  }
  const reports = useProjectQuery<ReviewExperimentReport[]>(
    'project.review_experiments',
    projectId,
    Array.isArray,
    undefined,
    { kinds: events },
  );
  const strategies = useReviewStrategies(open ? projectId : null);
  const strategyActive = strategies.read?.adoptions?.some((a) => a.status === 'active') ?? false;
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<{ id: string; stop: boolean } | null>(null);
  const [error, setError] = useState('');
  const current = reports.read?.find((r) => r.experiment.stopped_at === undefined);
  const waiting =
    pending &&
    !reports.read?.some(
      (r) =>
        r.experiment.id === pending.id && (!pending.stop || r.experiment.stopped_at !== undefined),
    );
  const locked = busy || !!waiting || reports.stale || !!reports.error || !reports.read;
  async function change(stop?: ReviewExperiment) {
    if (
      locked ||
      (stop ? current?.experiment.id !== stop.id : !!current || strategyActive || !label.trim())
    )
      return;
    setBusy(true);
    setError('');
    const result = stop
      ? await runCommand('review_experiment.stop', { experiment_id: stop.id }, stop.revision)
      : await runCommand(
          'review_experiment.start',
          { project_id: projectId, label: label.trim() },
          null,
        );
    if (result.ok) {
      const id = stop?.id ?? (result.value as ReviewExperiment).id;
      if (id) setPending({ id, stop: !!stop });
      if (!stop) setLabel('');
    } else setError(failureText(result.error));
    setBusy(false);
    reports.reload();
  }
  if (!open && !wanted && !reports.read?.length) return null;
  return (
    <details className="dl-experiment" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        {t({ id: 'project.experiment.title', defaultMessage: 'Workflow experiments' })}
      </summary>
      {open && (
        <div className="dl-section">
          {reports.read && (
            <div>
              <button type="button" className="btn sm" onClick={reports.reload}>
                {t({
                  id: 'project.experiment.refresh',
                  defaultMessage: 'Refresh experiment results',
                })}
              </button>
            </div>
          )}
          {reports.error && <LoadError message={reports.error} onRetry={reports.reload} />}
          {!reports.read && !reports.error && <Skeleton />}
          {reports.read && !current && strategyActive && (
            <p>
              {t({
                id: 'project.strategy.stopAdoption',
                defaultMessage:
                  'Roll back the active review strategy before starting a new experiment.',
              })}
            </p>
          )}
          {reports.read && !current && (
            <form
              className="pj-rf-row"
              onSubmit={(e) => {
                e.preventDefault();
                void change();
              }}
            >
              <label className="pj-rf-fld">
                {t({ id: 'project.experiment.name', defaultMessage: 'Experiment name' })}
                <input
                  className="inp"
                  value={label}
                  maxLength={120}
                  disabled={locked}
                  onChange={(e) => setLabel(e.target.value)}
                />
              </label>
              <button
                type="submit"
                className="btn"
                disabled={locked || strategyActive || !label.trim()}
              >
                {t({ id: 'project.experiment.start', defaultMessage: 'Start experiment' })}
              </button>
            </form>
          )}
          {reports.read?.map((report) => (
            <div className="dl-section" key={report.experiment.id}>
              <header>
                <h3 className="pj-h2">{report.experiment.label}</h3>
                <span>
                  {report.experiment.stopped_at === undefined
                    ? t({ id: 'project.experiment.active', defaultMessage: 'Enrolling reviews' })
                    : t(
                        { id: 'project.experiment.stopped', defaultMessage: 'Stopped on {date}' },
                        { date: whenText(report.experiment.stopped_at) },
                      )}
                </span>
                {report.experiment.stopped_at === undefined && (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={locked}
                    onClick={() => void change(report.experiment)}
                  >
                    {t({ id: 'project.experiment.stop', defaultMessage: 'Stop experiment' })}
                  </button>
                )}
              </header>
              <ExperimentCounts report={report} />
            </div>
          ))}
          {!!reports.read?.length && (
            <p>
              {t({
                id: 'project.experiment.limit',
                defaultMessage:
                  'Each delivery and contract version contributes its first eligible follow-up. Small samples cannot establish which policy performs better. Token totals cover only reported usage.',
              })}
            </p>
          )}
          {error && <p role="alert">{error}</p>}
          <ReviewStrategyPanel
            read={strategies}
            projectId={projectId}
            experimentActive={!!current}
          />
        </div>
      )}
    </details>
  );
}
