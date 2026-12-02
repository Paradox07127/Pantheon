import { useState } from 'react';
import type {
  ReviewStrategyEvidence,
  ReviewStrategyEvidenceView,
  ReviewStrategyAdoption,
} from '@pantheon/domain';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { useNow } from '../../data/needs-you';
import { runtimeName } from '../../components/RuntimeGlyph';
import { t } from '../../i18n';
import { dayText } from '../../lib/time-text';
import { ReviewReceipt } from './BranchReview';
import { strategyReason, type StrategyRequest } from './review-strategy-model';
import { Digest, Place } from './delivery-visuals';

const day = 86400000;
const localDate = (at: number) => {
  const d = new Date(at);
  return new Date(at - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
};
const when = (at: number) => dayText(at, Date.now(), { time: true });
const outcome = (value: string) =>
  t(
    {
      id: 'project.strategy.outcome',
      defaultMessage: '{value, select, pass {Pass} fail {Fail} other {Unknown}}',
    },
    { value },
  );
const signature = (
  e: Pick<ReviewStrategyEvidence, 'runtime' | 'adapter_version' | 'model' | 'effort'>,
) =>
  t(
    {
      id: 'project.strategy.runtime',
      defaultMessage: '{runtime} adapter {adapter}, model {model}, effort {effort}',
    },
    {
      runtime: runtimeName(e.runtime),
      adapter: e.adapter_version,
      model: e.model,
      effort: e.effort,
    },
  );
const activeStatus = (status: ReviewStrategyAdoption['status']) =>
  t(
    {
      id: 'project.strategy.adoptionState',
      defaultMessage:
        '{status, select, active {Active adoption} exhausted {Uses exhausted} expired {Adoption expired} revoked {Reverted to ordinary review} other {Adoption invalid}}',
    },
    { status },
  );

function Proof({ e }: { e: ReviewStrategyEvidence }) {
  return (
    <details>
      <summary>
        {t({
          id: 'project.strategy.proof',
          defaultMessage: 'Inspect signed evidence and paired cases',
        })}
      </summary>
      <p>
        {t(
          {
            id: 'project.strategy.externalReceipt',
            defaultMessage: 'External source case {caseId}, run {run}, receipt {receipt}',
          },
          { caseId: e.source_case_id, run: e.source_run_id, receipt: e.source_receipt_id },
        )}
      </p>
      <p>
        {t(
          {
            id: 'project.strategy.provenance',
            defaultMessage: 'Mapping v{revision}, verified {at}, expires {expires}',
          },
          { revision: e.mapping_revision, at: when(e.verified_at), expires: when(e.expires_at) },
        )}
      </p>
      <dl>
        <dt>{t({ id: 'project.strategy.candidateHash', defaultMessage: 'Candidate digest' })}</dt>
        <dd>
          <Digest value={e.candidate_hash} />
        </dd>
        <dt>
          {t({ id: 'project.strategy.implementation', defaultMessage: 'Implementation digest' })}
        </dt>
        <dd>
          <Digest value={e.implementation_hash} />
        </dd>
        <dt>{t({ id: 'project.strategy.sourceHash', defaultMessage: 'Source digest' })}</dt>
        <dd>
          <Digest value={e.source_hash} />
        </dd>
        <dt>{t({ id: 'project.strategy.signer', defaultMessage: 'Signer fingerprint' })}</dt>
        <dd>
          <Digest value={e.signer_hash} />
        </dd>
        <dt>{t({ id: 'project.strategy.attestation', defaultMessage: 'Attestation digest' })}</dt>
        <dd>
          <Digest value={e.attestation_hash} />
        </dd>
      </dl>
      {e.checks.length > 0 && (
        <ul>
          {e.checks.map((check) => (
            <li key={check.id}>
              <code>{check.id}</code> — {check.scope} — {outcome(check.outcome)}
            </li>
          ))}
        </ul>
      )}
      {e.pairs.map((pair, index) => (
        <details key={pair.case_id + index}>
          <summary>
            <code>{pair.case_id}</code>{' '}
            {t(
              {
                id: 'project.strategy.pair',
                defaultMessage: 'Baseline {baseline}, candidate {treatment}',
              },
              { baseline: outcome(pair.baseline), treatment: outcome(pair.treatment) },
            )}
          </summary>
          <p>
            {t(
              {
                id: 'project.strategy.pairReceipts',
                defaultMessage:
                  'Baseline run {baselineRun} ({baselineReceipt}), candidate run {candidateRun} ({candidateReceipt})',
              },
              {
                baselineRun: pair.baseline_run_id,
                baselineReceipt: pair.baseline_receipt_id,
                candidateRun: pair.treatment_run_id,
                candidateReceipt: pair.treatment_receipt_id,
              },
            )}
          </p>
          <p>
            {t(
              {
                id: 'project.strategy.pairCost',
                defaultMessage:
                  'Cost within limit: {cost, select, yes {Yes} no {No} other {Unknown}}. New misses: {misses}. New false blocks: {blocks}.',
              },
              {
                cost:
                  pair.cost_within_limit === null
                    ? 'unknown'
                    : pair.cost_within_limit
                      ? 'yes'
                      : 'no',
                misses: pair.new_misses ?? '—',
                blocks: pair.new_false_blocks ?? '—',
              },
            )}
          </p>
        </details>
      ))}
    </details>
  );
}

export function ReviewStrategyEvidencePanel({
  projectId,
  view,
  locked,
  experimentActive,
  error,
  clearError,
  request,
}: {
  projectId: string;
  view: ReviewStrategyEvidenceView;
  locked: boolean;
  experimentActive: boolean;
  error: string;
  clearError: () => void;
  request: StrategyRequest;
}) {
  const [preview, setPreview] = useState<ReviewStrategyEvidence | null>(null);
  const [uses, setUses] = useState('1');
  const [deadline, setDeadline] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const now = useNow(15000, view.evidence.length > 0);
  const activeScope = (e: ReviewStrategyEvidence) =>
    view.adoptions?.some(
      (a) => a.status === 'active' && a.root === e.root && a.runtime === e.runtime,
    );
  const eligible = (e: ReviewStrategyEvidence) =>
    view.provider_status === 'ready' &&
    !experimentActive &&
    !activeScope(e) &&
    !!view.mapping &&
    e.root === view.mapping.root &&
    e.mapping_revision === view.mapping.revision &&
    e.eligible &&
    e.expires_at > Math.max(now, Date.now());
  const current =
    preview &&
    view.evidence.find(
      (e) =>
        e.id === preview.id &&
        e.revision === preview.revision &&
        e.attestation_hash === preview.attestation_hash,
    );
  const max = Number(uses);
  const expires = new Date(deadline).getTime();
  const withinLimits =
    !!current &&
    Number.isSafeInteger(max) &&
    max >= 1 &&
    max <= 100 &&
    expires > Date.now() &&
    expires <= Math.min(Date.now() + 7 * day, current.expires_at);
  const canConfirm = !!current && eligible(current) && withinLimits && !locked && !submitting;
  const show = (e: ReviewStrategyEvidence) => {
    clearError();
    setPreview(e);
    setUses('1');
    setDeadline(localDate(Math.min(Date.now() + day, e.expires_at)));
  };
  async function adopt() {
    if (!canConfirm || !current || !eligible(current) || expires <= Date.now()) return;
    setSubmitting(true);
    if (
      await request(
        'review_strategy.adopt',
        { project_id: projectId, evidence_id: current.id, max_uses: max, expires_at: expires },
        current.revision,
      )
    )
      setPreview(null);
    setSubmitting(false);
  }
  const receipt = (id: string, root: string, key: string, label: string) => (
    <div>
      <button
        className="btn sm"
        type="button"
        aria-expanded={open === key}
        onClick={() => setOpen(open === key ? null : key)}
      >
        {label}
      </button>
      {open === key && <ReviewReceipt id={id} root={root} />}
    </div>
  );
  return (
    <>
      {experimentActive && view.evidence.some((e) => e.eligible) && (
        <p>
          {t({
            id: 'project.strategy.stopExperiment',
            defaultMessage: 'Stop the active review experiment before adopting a strategy.',
          })}
        </p>
      )}
      {view.evidence.map((e) => (
        <section className="dl-section" key={e.id} aria-label={e.candidate_id}>
          <header>
            <b>{e.candidate_id}</b>
            <span>
              {t(
                { id: 'project.strategy.release', defaultMessage: 'Release {release}' },
                { release: e.release_id },
              )}
            </span>
          </header>
          <p>
            <Place path={e.root} /> — <code>{e.strategy}</code>
          </p>
          <p>{signature(e)}</p>
          {e.reason && <p role="status">{strategyReason(e.reason)}</p>}
          {!e.reason && e.expires_at <= Date.now() && <p>{strategyReason('rsi_expired')}</p>}
          {!e.reason && !e.eligible && (
            <p>
              {t({
                id: 'project.strategy.denied',
                defaultMessage: 'Evidence is ineligible for adoption.',
              })}
            </p>
          )}
          {activeScope(e) && (
            <p>
              {t({
                id: 'project.strategy.revokeFirst',
                defaultMessage:
                  'Roll back the active adoption for this repository and runtime before adopting another candidate.',
              })}
            </p>
          )}
          <Proof e={e} />
          {receipt(
            e.review_id,
            e.root,
            'evidence/' + e.id,
            t({
              id: 'project.strategy.verifiedSource',
              defaultMessage: 'Open verified source review',
            }),
          )}
          {eligible(e) && (
            <div>
              <button type="button" className="btn" disabled={locked} onClick={() => show(e)}>
                {t({ id: 'project.strategy.preview', defaultMessage: 'Preview bounded adoption' })}
              </button>
            </div>
          )}
        </section>
      ))}
      {(view.adoptions ?? []).map((a) => (
        <section className="dl-section" key={a.id} aria-label={a.id}>
          <header>
            <b>{activeStatus(a.status)}</b>
            <code>{a.candidate_id}</code>
          </header>
          <p>
            <Place path={a.root} />
          </p>
          <p>{signature(a)}</p>
          <p>
            {t(
              {
                id: 'project.strategy.history',
                defaultMessage:
                  'Adopted by {by} on {at}. Expires {expires}. Reserved uses: {used} of {max}. Available: {remaining}.',
              },
              {
                by: a.adopted_by,
                at: when(a.adopted_at),
                expires: when(a.expires_at),
                used: a.used_count,
                remaining: a.status === 'active' ? Math.max(0, a.max_uses - a.used_count) : 0,
                max: a.max_uses,
              },
            )}
          </p>
          <p>
            {t(
              {
                id: 'project.strategy.linkedEvidence',
                defaultMessage: 'Evidence {evidence} v{version}, release {release}',
              },
              { evidence: a.evidence_id, version: a.evidence_revision, release: a.release_id },
            )}
          </p>
          {a.reason && <p>{strategyReason(a.reason)}</p>}
          {a.revoked_at != null && (
            <p>
              {t(
                { id: 'project.strategy.revoked', defaultMessage: 'Rolled back by {by} on {at}' },
                { by: a.revoked_by ?? '—', at: when(a.revoked_at) },
              )}
            </p>
          )}
          {!!a.recent_uses?.length && (
            <details>
              <summary>
                {t(
                  { id: 'project.strategy.uses', defaultMessage: 'Recent strategy uses ({count})' },
                  { count: a.recent_uses.length },
                )}
              </summary>
              {a.recent_uses.map((use) => (
                <div key={use.review_id}>
                  <p>
                    <code>{use.head_sha}</code> —{' '}
                    {t(
                      {
                        id: 'project.strategy.useState',
                        defaultMessage:
                          '{state, select, applied {Applied to the dispatched prompt} reserved {Reserved before dispatch} other {Skipped}}',
                      },
                      { state: use.state },
                    )}
                  </p>
                  {use.reason && <p>{strategyReason(use.reason)}</p>}
                  {receipt(
                    use.review_id,
                    a.root,
                    'use/' + use.review_id,
                    t(
                      { id: 'project.strategy.useReceipt', defaultMessage: 'Open review {id}' },
                      { id: use.review_id },
                    ),
                  )}
                </div>
              ))}
            </details>
          )}
          {a.status !== 'revoked' && (
            <div>
              <button
                type="button"
                className="btn sm"
                disabled={locked}
                onClick={() =>
                  void request('review_strategy.revoke', { adoption_id: a.id }, a.revision)
                }
              >
                {t({ id: 'project.strategy.revoke', defaultMessage: 'Roll back this strategy' })}
              </button>
            </div>
          )}
        </section>
      ))}
      {preview && (
        <ConfirmDialog
          open
          title={t({ id: 'project.strategy.preview', defaultMessage: 'Preview bounded adoption' })}
          onOpenChange={(value) => {
            if (!value && !submitting) setPreview(null);
          }}
          error={error || undefined}
          cancelDisabled={submitting}
          cancelClassName="btn"
          cancelLabel={t({ id: 'project.delivery.cancel', defaultMessage: 'Cancel' })}
          confirmClassName="btn pri"
          confirmLabel={t({
            id: 'project.strategy.adopt',
            defaultMessage: 'Confirm bounded adoption',
          })}
          disabled={!canConfirm}
          onConfirm={() => void adopt()}
        >
          <div className="dl-confirm dl-form">
            <p className="dl-wide">
              <Place path={preview.root} /> — <code>{preview.candidate_id}</code> /{' '}
              <code>{preview.release_id}</code>
            </p>
            <p className="dl-wide">{signature(preview)}</p>
            <p className="dl-wide">
              {t({
                id: 'project.strategy.adoptScope',
                defaultMessage:
                  'Include prior rejection evidence in qualifying follow-up reviews for this project and runtime until the deadline or use limit. This changes the local review policy.',
              })}
            </p>
            <label className="pj-rf-fld">
              {t({ id: 'project.strategy.maxUses', defaultMessage: 'Maximum uses' })}
              <input
                className="inp"
                type="number"
                min={1}
                max={100}
                step={1}
                disabled={submitting}
                value={uses}
                onChange={(e) => setUses(e.target.value)}
              />
            </label>
            <label className="pj-rf-fld">
              {t({ id: 'project.strategy.deadline', defaultMessage: 'Adoption deadline' })}
              <input
                className="inp"
                type="datetime-local"
                step={1}
                min={localDate(Date.now())}
                max={localDate(Math.min(preview.expires_at, Date.now() + 7 * day))}
                disabled={submitting}
                value={deadline}
                onChange={(e) => setDeadline(e.target.value)}
              />
            </label>
            {(!current || !eligible(current)) && (
              <p className="dl-wide" role="status">
                {t({
                  id: 'project.strategy.changed',
                  defaultMessage:
                    'The evidence or project scope changed. Close this preview and verify the current evaluation.',
                })}
              </p>
            )}
            {!withinLimits && current && (
              <p className="dl-wide" role="status">
                {t({
                  id: 'project.strategy.limits',
                  defaultMessage:
                    'Choose 1 to 100 uses and a future deadline within seven days and before the evidence expires.',
                })}
              </p>
            )}
          </div>
        </ConfirmDialog>
      )}
    </>
  );
}
