import { useState } from 'react';
import type { DeliveryView } from '@pantheon/protocol';
import { t } from '../../i18n';
import { dayText } from '../../lib/time-text';
import { GATE_STATES } from '../../lib/gate-model';
import { runtimeName } from '../../components/RuntimeGlyph';
import { reasonText } from '../../data/needs-you';
import { versionLabel } from './DeliveryContract';
import { ReviewReceipt } from './BranchReview';
import { StateGlyph, type GlyphName } from '../../components/SessionStateIcon';

const gateState = (gate: DeliveryView['landings'][number]['gate_results'][number]) =>
  gate.state === 'skipped'
    ? 'skipped'
    : gate.timed_out
      ? 'timed_out'
      : gate.exit_code === 0 && gate.state !== 'failed'
        ? 'passed'
        : 'failed';
const GATE_GLYPH: Record<ReturnType<typeof gateState>, GlyphName> = {
  passed: 'done',
  failed: 'failed',
  timed_out: 'failed',
  skipped: 'discarded',
};
const LANDING_GLYPH: Record<string, GlyphName> = {
  queued: 'ready',
  running: 'merging',
  landed: 'merged',
  blocked: 'failed',
};

export function DeliveryHistory({ view }: { view: DeliveryView }) {
  const [selected, setSelected] = useState<string | null>(null);
  const attempts = [
    ...view.reviews.map((review) => ({
      id: review.id,
      at: review.started_at ?? review.ended_at,
      review,
      landing: null,
    })),
    ...view.landings.map((landing) => ({
      id: landing.id,
      at: landing.queued_at ?? landing.started_at ?? landing.ended_at,
      review: null,
      landing,
    })),
  ].sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity));
  return (
    <section
      className="dl-history"
      aria-label={t({ id: 'project.delivery.history', defaultMessage: 'Delivery history' })}
    >
      <h3 className="pj-h2">
        {t({ id: 'project.delivery.history', defaultMessage: 'Delivery history' })}
      </h3>
      <ol>
        <li>
          <time dateTime={new Date(view.delivery.created_at).toISOString()}>
            {dayText(view.delivery.created_at, Date.now(), { time: true })}
          </time>
          <span className="dl-tl-g">
            <StateGlyph name="idle" />
          </span>
          <span>{t({ id: 'project.delivery.created', defaultMessage: 'Delivery created' })}</span>
        </li>
        {attempts.map(({ id, at, review, landing }) => (
          <li key={id}>
            {at !== null ? (
              <time dateTime={new Date(at).toISOString()}>
                {dayText(at, Date.now(), { time: true })}
              </time>
            ) : (
              <span />
            )}
            <span className="dl-tl-g">
              <StateGlyph
                name={
                  review
                    ? review.state === 'running'
                      ? 'running'
                      : review.state === 'failed'
                        ? 'failed'
                        : review.state !== 'completed'
                          ? 'reconciling'
                          : review.complete_pass
                            ? 'done'
                            : 'failed'
                    : (LANDING_GLYPH[landing!.state] ?? 'reconciling')
                }
              />
            </span>
            {review ? (
              <div>
                <button
                  type="button"
                  className="btn sm"
                  aria-expanded={selected === id}
                  onClick={() => setSelected(selected === id ? null : id)}
                >
                  {t(
                    {
                      id: 'project.delivery.reviewReceipt',
                      defaultMessage: 'Review receipt for {sha} ({runtime})',
                    },
                    {
                      runtime: review.runtimes.map(runtimeName).join(', '),
                      sha: review.head_sha?.slice(0, 8) ?? '—',
                    },
                  )}
                </button>
                <span className="dl-meta">
                  {t(
                    {
                      id: 'project.delivery.reviewState',
                      defaultMessage:
                        '{state, select, running {Reviewing} failed {Failed} pass {Passed} fail {Changes requested} other {No complete pass}}',
                    },
                    {
                      state:
                        review.state !== 'completed'
                          ? review.state
                          : review.complete_pass
                            ? 'pass'
                            : review.verdicts.some((v) => v.verdict === 'fail')
                              ? 'fail'
                              : 'other',
                    },
                  )}
                </span>
                <span className="dl-meta">{versionLabel(review.contract_version ?? 0)}</span>
                {selected === id && <ReviewReceipt key={id} id={id} root={view.delivery.root} />}
              </div>
            ) : (
              landing && (
                <div>
                  <b>
                    {t(
                      {
                        id: 'project.delivery.landingState',
                        defaultMessage:
                          '{state, select, queued {Landing queued} running {Running gate and landing} landed {Landed} blocked {Landing blocked} other {No changes landed}}',
                      },
                      { state: landing.state },
                    )}
                  </b>
                  <span className="dl-meta">{versionLabel(landing.contract_version ?? 0)}</span>
                  {landing.to_sha && (
                    <code title={landing.to_sha}> {landing.to_sha.slice(0, 8)}</code>
                  )}
                  {landing.target_sha && landing.state === 'landed' && (
                    <p>
                      {t(
                        {
                          id: 'project.delivery.previousTarget',
                          defaultMessage: 'Previous target {sha}',
                        },
                        { sha: landing.target_sha.slice(0, 8) },
                      )}
                    </p>
                  )}
                  {landing.reason && <p>{reasonText(landing.reason)}</p>}
                  {landing.review_id && (
                    <div>
                      <button
                        type="button"
                        className="btn sm"
                        aria-expanded={selected === id}
                        onClick={() => setSelected(selected === id ? null : id)}
                      >
                        {t({
                          id: 'project.delivery.landingReview',
                          defaultMessage: 'Review used for this landing',
                        })}
                      </button>
                      {selected === id && (
                        <ReviewReceipt
                          key={landing.review_id}
                          id={landing.review_id}
                          root={view.delivery.root}
                        />
                      )}
                    </div>
                  )}
                  {landing.gate_results.length > 0 && (
                    <div className="dl-gates">
                      {landing.gate_results.map((gate, i) => (
                        <details key={i}>
                          <summary className="chip">
                            <StateGlyph name={GATE_GLYPH[gateState(gate)]} />
                            {gate.name}
                            <span className="dl-meta">{GATE_STATES[gateState(gate)].label}</span>
                          </summary>
                          <pre>{gate.output}</pre>
                        </details>
                      ))}
                    </div>
                  )}
                </div>
              )
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}
