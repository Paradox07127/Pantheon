import { useState } from 'react';
import type { DeliveryDispatch } from '@pantheon/domain';
import type { DeliveryView } from '@pantheon/protocol';
import { LoadError } from '../../components/LoadError';
import { Skeleton } from '../../components/PanelBoundary';
import { runtimeName } from '../../components/RuntimeGlyph';
import { runCommand } from '../../data/commands';
import { failureText, reasonText } from '../../lib/daemon-text';
import { t } from '../../i18n';
import { ReviewReceipt } from './BranchReview';
import { StateGlyph } from '../../components/SessionStateIcon';
import { Steps, Who, lifecycle } from './delivery-visuals';
import { versionLabel } from './DeliveryContract';
import { shortSha } from '../../data/format';

export function DeliveryDispatches({
  view,
  rows,
  locked,
  reload,
  error,
  retry,
}: {
  view: DeliveryView;
  rows: DeliveryDispatch[] | null;
  locked: boolean;
  reload: () => void;
  error: string | null;
  retry: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<{ id: string; cancel: boolean } | null>(null);
  const [failure, setFailure] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const version = view.delivery.contract?.version ?? 0;
  const waiting =
    pending &&
    (!pending.cancel
      ? !rows?.some((row) => row.id === pending.id)
      : rows?.some((row) => row.id === pending.id && row.state === 'queued'));
  const disabled = locked || busy || !!waiting || !rows || !!error;
  const canQueue =
    (view.stage === 'review' || view.stage === 'fix') &&
    view.can_review &&
    !!view.base_sha &&
    !!view.head_sha &&
    !rows?.some(
      (row) => row.state === 'queued' || row.state === 'dispatched' || row.state === 'acknowledged',
    );
  async function request(cancel?: DeliveryDispatch) {
    if (disabled || (cancel ? cancel.state !== 'queued' : !canQueue)) return;
    setFailure('');
    setBusy(true);
    const result = cancel
      ? await runCommand('delivery.dispatch.cancel', { dispatch_id: cancel.id }, cancel.revision)
      : await runCommand(
          'delivery.dispatch.queue',
          {
            delivery_id: view.delivery.id,
            base_sha: view.base_sha,
            head_sha: view.head_sha,
            contract_version: version,
          },
          null,
        );
    if (result.ok) {
      const id = cancel?.id ?? (result.value as DeliveryDispatch).id;
      if (id) setPending({ id, cancel: !!cancel });
    } else setFailure(failureText(result.error));
    setBusy(false);
    reload();
  }
  const title = t({ id: 'project.delivery.dispatch', defaultMessage: 'Review dispatch' });
  return (
    <section className="dl-section" aria-label={title}>
      <header>
        <h3 className="pj-h2">{title}</h3>
      </header>
      {error && <LoadError message={error} onRetry={retry} />}
      {!rows && !error && <Skeleton />}
      {rows && canQueue && (
        <>
          <p>
            {t(
              {
                id: 'project.delivery.queueScope',
                defaultMessage:
                  'Queue one automatic review by {reviewer} for this exact range and contract version.',
              },
              { reviewer: runtimeName(view.delivery.reviewer) },
            )}
          </p>
          <div className="pj-rf-row">
            <code title={(view.base_sha ?? '') + '..' + (view.head_sha ?? '')}>
              {view.base_sha && shortSha(view.base_sha)}…{view.head_sha && shortSha(view.head_sha)}
            </code>
            <span>{versionLabel(version)}</span>
            <button
              type="button"
              className="btn"
              disabled={disabled}
              onClick={() => void request()}
            >
              {t({ id: 'project.delivery.queueReview', defaultMessage: 'Queue review' })}
            </button>
          </div>
        </>
      )}
      {rows && !rows.length && !canQueue && (
        <p>{t({ id: 'project.delivery.noDispatches', defaultMessage: 'No review dispatches.' })}</p>
      )}
      {!!rows?.length && (
        <ol className="dl-dispatch-list">
          {rows.map((row, i) => (
            <li key={row.id}>
              <div className="pj-rf-row">
                <StateGlyph
                  name={
                    row.state === 'completed'
                      ? 'done'
                      : row.state === 'failed'
                        ? 'failed'
                        : row.state === 'cancelled'
                          ? 'discarded'
                          : row.state === 'unknown'
                            ? 'reconciling'
                            : row.state === 'queued'
                              ? 'ready'
                              : 'running'
                  }
                />
                <b>
                  {t(
                    {
                      id: 'project.delivery.dispatchState',
                      defaultMessage:
                        '{state, select, queued {Queued} dispatched {Dispatched, awaiting runtime receipt} acknowledged {Runtime confirmed receipt} completed {Review finished} cancelled {Cancelled} failed {Dispatch failed} other {Outcome unknown}}',
                    },
                    {
                      state:
                        row.state === 'acknowledged' && row.acknowledged_at == null
                          ? 'dispatched'
                          : row.state,
                    },
                  )}
                </b>
                <Who runtime={row.reviewer} />
                <code className="dv-sha" title={row.base_sha + '..' + row.head_sha}>
                  {shortSha(row.base_sha)}…{shortSha(row.head_sha)}
                </code>
                <span>{versionLabel(row.contract_version)}</span>
              </div>
              {(i === 0 || ['queued', 'dispatched', 'acknowledged'].includes(row.state)) && (
                <Steps
                  size="sm"
                  label={t({
                    id: 'project.delivery.dispatchSteps',
                    defaultMessage: 'Dispatch progress',
                  })}
                  steps={lifecycle(
                    [row.requested_at, row.dispatched_at, row.acknowledged_at, row.finished_at],
                    row.state === 'completed'
                      ? 'done'
                      : row.state === 'failed'
                        ? 'bad'
                        : row.state === 'unknown'
                          ? 'unknown'
                          : row.state === 'cancelled'
                            ? 'todo'
                            : 'now',
                  ).map((step, i) => ({
                    ...step,
                    key: String(i),
                    label: t(
                      {
                        id: 'project.delivery.dispatchStep',
                        defaultMessage:
                          '{step, select, 0 {Queued} 1 {Sent} 2 {Receipt} other {Finished}}',
                      },
                      { step: i },
                    ),
                    ...(i === 2 &&
                      row.acknowledged_at != null && {
                        label: t({
                          id: 'project.delivery.dispatchAcked',
                          defaultMessage: 'Receipt confirmed',
                        }),
                      }),
                  }))}
                />
              )}
              {row.reason && (
                <p>
                  {t(
                    {
                      id: 'project.delivery.dispatchReason',
                      defaultMessage:
                        '{reason, select, reviewer_unavailable {Waiting for the assigned reviewer to connect.} runtime_held {The assigned reviewer is paused.} reviewer_capacity {Waiting for a free review slot.} project_budget_exhausted {Waiting for available project input-token budget.} missing_execution_receipt {Execution receipt missing. Inspect the linked review before retrying.} native_delivery_unknown {The runtime could not confirm receipt. Inspect the linked review before retrying.} dispatch_receipt_unknown {The dispatch outcome could not be confirmed. Inspect the review history before retrying.} revision_conflict {The snapshot changed. Inspect the current range and contract before queueing again.} review_failed {The review failed. Inspect its receipt.} other {{detail}}}',
                    },
                    { reason: row.reason, detail: reasonText(row.reason) },
                  )}
                </p>
              )}
              {row.state === 'queued' && (
                <button
                  type="button"
                  className="btn sm"
                  disabled={disabled}
                  onClick={() => void request(row)}
                >
                  {t({
                    id: 'project.delivery.cancelDispatch',
                    defaultMessage: 'Cancel queued review',
                  })}
                </button>
              )}
              {row.review_id && (
                <div>
                  <button
                    type="button"
                    className="btn sm"
                    aria-expanded={open === row.id}
                    onClick={() => setOpen(open === row.id ? null : row.id)}
                  >
                    {t({
                      id: 'project.delivery.dispatchReceipt',
                      defaultMessage: 'Open dispatched review receipt',
                    })}
                  </button>
                  {open === row.id && (
                    <ReviewReceipt
                      key={row.review_id}
                      id={row.review_id}
                      root={view.delivery.root}
                    />
                  )}
                </div>
              )}
            </li>
          ))}
        </ol>
      )}
      {failure && <p role="alert">{failure}</p>}
    </section>
  );
}
