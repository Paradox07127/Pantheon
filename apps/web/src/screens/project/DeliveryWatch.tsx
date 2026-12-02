import { useState } from 'react';
import type { DeliveryDispatch, DeliveryWatch as Watch } from '@pantheon/domain';
import type { DeliveryView } from '@pantheon/protocol';
import { runtimeName } from '../../components/RuntimeGlyph';
import { runCommand } from '../../data/commands';
import { failureText, reasonText } from '../../data/needs-you';
import { t } from '../../i18n';
import { dayText } from '../../lib/time-text';
import { ReviewReceipt } from './BranchReview';
import { versionLabel } from './DeliveryContract';
import { PathText } from '../../components/PathText';
import { StateGlyph } from '../../components/SessionStateIcon';
import { Digest, Flow, Place, Sha, Steps, Who, lifecycle } from './delivery-visuals';

const day = 86400000;
const localInput = (at: number) => {
  const date = new Date(at);
  return new Date(at - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
const when = (at: number) => dayText(at, Date.now(), { time: true });
const canCancel = (watch: Watch) =>
  watch.state === 'armed' || (watch.state === 'consumed' && watch.dispatch_state === 'queued');
const stateName = (watch: Watch) =>
  t(
    {
      id: 'project.watch.state',
      defaultMessage:
        '{state, select, armed {Waiting for a new commit} consumed {Commit captured} queued {Review queued} dispatched {Review dispatched} acknowledged {Runtime confirmed receipt} completed {Review finished} cancelled {Authorization cancelled} expired {Authorization expired} failed {Authorization failed} job_failed {Review failed} job_cancelled {Queued review cancelled} unknown {Review delivery needs verification} other {Unknown state}}',
    },
    {
      state:
        watch.state === 'consumed' && watch.dispatch_state
          ? watch.dispatch_state === 'failed' || watch.dispatch_state === 'cancelled'
            ? 'job_' + watch.dispatch_state
            : watch.dispatch_state
          : watch.state,
    },
  );

export function DeliveryWatch({
  view,
  dispatches,
  stale,
  reload,
  decision,
}: {
  decision?: { id: string; revision: number };
  view: DeliveryView;
  dispatches: DeliveryDispatch[] | null;
  stale: boolean;
  reload: () => void;
}) {
  const { delivery } = view;
  const rows = view.watches ?? [];
  const version = delivery.contract?.version ?? 0;
  const accepted = (view.handoffs ?? []).find(
    (h) =>
      h.state === 'accepted' &&
      h.reply === 'accepted' &&
      h.recalled_at == null &&
      h.contract_version === version &&
      h.expected_head === view.head_sha &&
      h.expected_target === view.target_sha &&
      (h.review_id ?? null) === (view.stage === 'fix' ? view.review_id : null),
  );

  const [expiry, setExpiry] = useState(() => (decision ? localInput(Date.now() + day) : ''));
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<{ id: string; cancel: boolean } | null>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const eligible = !!(
    view.can_arm_watch &&
    accepted &&
    delivery.contract?.accepted &&
    view.head_sha &&
    view.target_sha
  );
  const binding = JSON.stringify([
    delivery.revision,
    version,
    accepted?.id,
    view.head_sha,
    view.target_sha,
    delivery.reviewer,
  ]);
  const [preview, setPreview] = useState<string | null>(() =>
    decision && eligible ? binding : null,
  );
  const changed = preview !== null && preview !== binding;
  const expires = new Date(expiry).getTime();
  const validExpiry = () =>
    Number.isFinite(expires) && expires > Date.now() && expires <= Date.now() + 7 * day;
  const waiting =
    pending && !rows.some((w) => w.id === pending.id && (!pending.cancel || !canCancel(w)));
  const locked = busy || stale || !!waiting;
  const setup = () => {
    setPreview(binding);
    setExpiry(localInput(Date.now() + day));
    setError('');
  };
  async function submit(cancel?: Watch) {
    if (locked || (cancel ? !canCancel(cancel) : !eligible || !preview || changed)) return;
    if (!cancel && !validExpiry()) {
      setError(
        t({
          id: 'project.watch.expiryLimit',
          defaultMessage: 'Choose a future deadline within seven days.',
        }),
      );
      return;
    }
    setBusy(true);
    setError('');
    const result = cancel
      ? await runCommand('delivery.watch.cancel', { watch_id: cancel.id }, cancel.revision)
      : await runCommand(
          'delivery.watch.arm',
          {
            delivery_id: delivery.id,
            handoff_id: accepted!.id,
            contract_version: version,
            expected_head: view.head_sha,
            expected_target: view.target_sha,
            expires_at: expires,
            ...(decision && { decision_id: decision.id, decision_revision: decision.revision }),
          },
          delivery.revision,
        );
    if (result.ok) {
      const id = cancel?.id ?? (result.value as Watch).id;
      if (id) setPending({ id, cancel: !!cancel });
      setPreview(null);
    } else setError(failureText(result.error));
    setBusy(false);
    reload();
  }
  if (!rows.length && !preview && !eligible && view.stage !== 'writing' && view.stage !== 'fix')
    return null;
  const title = t({ id: 'project.watch.title', defaultMessage: 'Review after commit' });
  return (
    <section className="dl-section" aria-label={title}>
      <header>
        <h3 className="pj-h2">{title}</h3>
      </header>
      {eligible && !preview && (
        <div>
          <button type="button" className="btn sm" disabled={locked} onClick={setup}>
            {t({ id: 'project.watch.setup', defaultMessage: 'Set up commit watch' })}
          </button>
        </div>
      )}
      {!eligible && !rows.length && !preview && (
        <p>
          {t({
            id: 'project.watch.requiresReply',
            defaultMessage:
              'A writer must explicitly accept the current signed contract and commit range before a watch can be authorized.',
          })}
        </p>
      )}
      {preview && (
        <div className="dl-form">
          <div className="dl-wide">
            <p>
              <Place path={delivery.root} />
            </p>
            <p className="dl-route">
              <Sha refName={delivery.branch} sha={view.head_sha} />
              <Flow />
              <Sha refName={delivery.target_branch} sha={view.target_sha} />
            </p>
            <p>
              {versionLabel(version)} — {runtimeName(delivery.reviewer)}
            </p>
            {accepted && (
              <p>
                {t({ id: 'project.watch.writer', defaultMessage: 'Accepted writer session' })}{' '}
                <Digest value={accepted.session_id} />
              </p>
            )}
            <p>
              {t(
                {
                  id: 'project.watch.scope',
                  defaultMessage:
                    'Authorize one review by {reviewer} when a qualifying descendant commit appears on {branch}. The daemon can queue this review while the window is closed.',
                },
                { reviewer: runtimeName(delivery.reviewer), branch: delivery.branch },
              )}
            </p>
          </div>
          <label className="dl-wide pj-rf-fld">
            {t({ id: 'project.watch.expires', defaultMessage: 'Authorization deadline' })}
            <input
              type="datetime-local"
              className="inp"
              value={expiry}
              min={localInput(Date.now())}
              max={localInput(Date.now() + 7 * day)}
              disabled={busy}
              onChange={(e) => setExpiry(e.target.value)}
            />
          </label>
          {!validExpiry() && (
            <p className="dl-wide" role="status">
              {t({
                id: 'project.watch.expiryLimit',
                defaultMessage: 'Choose a future deadline within seven days.',
              })}
            </p>
          )}
          {(changed || !eligible) && (
            <p className="dl-wide" role="status">
              {t({
                id: 'project.watch.changed',
                defaultMessage:
                  'The delivery changed. Close this preview and check the current writer, commits and contract.',
              })}
            </p>
          )}
          <div className="pj-rf-row dl-wide">
            <button
              className="btn pri"
              type="button"
              disabled={locked || changed || !eligible || !validExpiry()}
              onClick={() => void submit()}
            >
              {t({ id: 'project.watch.arm', defaultMessage: 'Authorize next-commit review' })}
            </button>
            <button
              className="btn sm"
              type="button"
              disabled={busy}
              onClick={() => setPreview(null)}
            >
              {t({ id: 'project.delivery.cancel', defaultMessage: 'Cancel' })}
            </button>
          </div>
        </div>
      )}
      {rows.map((w) => {
        const job = dispatches?.find((d) => d.id === w.dispatch_id);
        const reason = w.reason ?? job?.reason;
        const reviewId = w.review_id ?? job?.review_id;
        return (
          <div className="dl-section" key={w.id}>
            <header>
              <StateGlyph
                name={
                  w.state === 'armed'
                    ? 'running'
                    : w.state === 'failed'
                      ? 'failed'
                      : w.state === 'consumed'
                        ? w.finished_at != null
                          ? 'done'
                          : 'running'
                        : 'discarded'
                }
              />
              <b>{stateName(w)}</b>
              <Who runtime={w.reviewer} />
              <span>{versionLabel(w.contract_version)}</span>
              {w.state === 'armed' && (
                <span className="chip">
                  {t(
                    { id: 'project.watch.deadline', defaultMessage: 'Until {at}' },
                    { at: when(w.expires_at) },
                  )}
                </span>
              )}
              <Digest value={w.id} />
            </header>
            <div className="dl-route">
              <Sha refName={w.branch} sha={w.armed_source_sha} />
              <Flow />
              <Sha refName={w.target_branch} sha={w.armed_target_sha} />
              <PathText path={w.root} className="dl-root" />
            </div>
            <Steps
              size="sm"
              label={t({ id: 'project.watch.steps', defaultMessage: 'Watch progress' })}
              steps={lifecycle(
                [
                  w.armed_at,
                  w.observed_at,
                  job?.acknowledged_at ?? job?.dispatched_at,
                  w.finished_at ?? job?.finished_at,
                ],
                w.state === 'failed'
                  ? 'bad'
                  : w.state === 'cancelled' || w.state === 'expired'
                    ? 'todo'
                    : w.state === 'consumed' && (w.finished_at ?? job?.finished_at) != null
                      ? 'done'
                      : 'now',
              ).map((step, i) => ({
                ...step,
                key: String(i),
                label: t(
                  {
                    id: 'project.watch.step',
                    defaultMessage:
                      '{step, select, 0 {Authorized} 1 {Commit seen} 2 {Review sent} other {Finished}}',
                  },
                  { step: i },
                ),
                ...(i === 1 &&
                  w.observed_head_sha && {
                    detail: (
                      <>
                        {step.detail}
                        <code
                          className="dv-sha"
                          title={w.observed_base_sha + '..' + w.observed_head_sha}
                        >
                          {w.observed_head_sha.slice(0, 8)}
                        </code>
                      </>
                    ),
                  }),
              }))}
            />
            {reason && (
              <p>
                {t(
                  {
                    id: 'project.watch.reason',
                    defaultMessage:
                      '{reason, select, watch_expired {The deadline passed. Authorize a new watch if review is still needed.} watch_cancelled {The authorization was cancelled.} watch_contract_changed {The signed contract or reviewer changed.} watch_handoff_changed {The accepted writer handoff changed.} watch_source_rewritten {The working branch no longer descends from the authorized commit.} watch_target_changed {The target branch moved. Check the new range.} watch_workspace_changed {The repository or branch identity changed.} watch_scope_changed {The approved snapshot changed.} watch_already_reviewed {Another review already claimed this work.} watch_review_conflict {Another review is active for this delivery.} watch_delivery_closed {The delivery is closed.} project_budget {Waiting for available project budget.} reviewer_capacity {Waiting for a free reviewer slot.} reviewer_unavailable {Waiting for the reviewer runtime to connect.} runtime_held {The reviewer runtime is paused.} native_delivery_unknown {Check the linked receipt to verify delivery.} dispatch_receipt_unknown {The dispatch outcome could not be confirmed.} missing_execution_receipt {The execution receipt is missing.} other {{detail}}}',
                  },
                  { reason, detail: reasonText(reason) },
                )}
              </p>
            )}
            {reviewId && (
              <div>
                <button
                  className="btn sm"
                  type="button"
                  aria-expanded={open === w.id}
                  onClick={() => setOpen(open === w.id ? null : w.id)}
                >
                  {t({
                    id: 'project.watch.receipt',
                    defaultMessage: 'Open review triggered by this watch',
                  })}
                </button>
                {open === w.id && <ReviewReceipt key={reviewId} id={reviewId} root={w.root} />}
              </div>
            )}
            {canCancel(w) && (
              <div>
                <button
                  className="btn sm"
                  type="button"
                  disabled={locked}
                  onClick={() => void submit(w)}
                >
                  {t({ id: 'project.watch.cancel', defaultMessage: 'Cancel watch authorization' })}
                </button>
              </div>
            )}
          </div>
        );
      })}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
