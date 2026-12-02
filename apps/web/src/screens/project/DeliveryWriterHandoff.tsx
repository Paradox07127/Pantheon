import { useRef, useState } from 'react';
import type { DeliveryHandoff } from '@pantheon/domain';
import type { DeliveryHandoffCandidate, DeliveryView } from '@pantheon/protocol';
import { Failure, Skeleton } from '../../components/PanelBoundary';
import { runtimeName } from '../../components/RuntimeGlyph';
import { Select } from '../../components/Select';
import { runCommand } from '../../data/commands';
import { readStorage, writeStorage } from '../../data/local-storage';
import { failureText, reasonText } from '../../data/needs-you';
import { useQuery } from '../../data/workbench-sessions';
import { t } from '../../i18n';
import { dayText } from '../../lib/time-text';
import { useShell } from '../../store';
import { versionLabel } from './DeliveryContract';
import { StateGlyph } from '../../components/SessionStateIcon';
import { Flow, Place, Sha, Steps, Who, clock, lifecycle } from './delivery-visuals';

const candidateParams = (delivery_id: string) => ({ delivery_id });
const acceptCandidates = (value: unknown): DeliveryHandoffCandidate[] | null =>
  Array.isArray(value) ? value : null;
const recallable: ReadonlySet<DeliveryHandoff['state']> = new Set([
  'queued',
  'assigned',
  'sending',
  'delivered',
  'accepted',
  'unknown',
  'unconfirmed',
]);
const when = (at: number) => dayText(at, Date.now(), { time: true });
const stateLabel = (state: DeliveryHandoff['state']) =>
  t(
    {
      id: 'project.handoff.state',
      defaultMessage:
        '{state, select, queued {Queued} assigned {Turn assigned} sending {Sending to runtime} delivered {Runtime received, awaiting writer reply} accepted {Writer accepted} declined {Writer declined} unconfirmed {No explicit writer reply} recalled {Recalled} failed {Handoff failed} other {Delivery unknown}}',
    },
    { state },
  );

function replayKey(
  slot: string,
  fingerprint: string,
  last: { current: { fingerprint: string; key: string } | null },
) {
  if (last.current?.fingerprint === fingerprint) return last.current.key;
  const saved = readStorage(slot);
  if (saved) {
    try {
      const row = JSON.parse(saved);
      if (row.fingerprint === fingerprint && typeof row.key === 'string') return row.key as string;
    } catch {}
  }
  const key = crypto.randomUUID();
  last.current = { fingerprint, key };
  writeStorage(slot, JSON.stringify(last.current));
  return key;
}

export function DeliveryWriterHandoff({
  view,
  stale,
  reload,
  decision,
}: {
  decision?: { id: string; revision: number };
  view: DeliveryView;
  stale: boolean;
  reload: () => void;
}) {
  const { delivery } = view;
  const replay = useRef<{ fingerprint: string; key: string } | null>(null);
  const rows = view.handoffs ?? [];
  const canOffer =
    (view.stage === 'writing' || view.stage === 'fix') &&
    view.can_offer_handoff === true &&
    (delivery.contract?.version ?? 0) > 0 &&
    !!delivery.contract?.accepted &&
    !!view.head_sha &&
    !!view.target_sha;
  const [picking, setPicking] = useState(!!decision);
  const [choice, setChoice] = useState<{
    session: DeliveryHandoffCandidate;
    binding: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<{ id: string; recall: boolean } | null>(null);
  const [failure, setFailure] = useState('');
  const candidates = useQuery(
    'delivery.handoff.candidates',
    picking && canOffer ? delivery.id : null,
    candidateParams,
    acceptCandidates,
    delivery.revision,
    {},
    true,
  );
  const current = candidates.data?.find((c) => c.session_id === choice?.session.session_id);
  const version = delivery.contract?.version ?? 0;
  const reviewId = view.stage === 'fix' ? view.review_id : null;
  const binding = JSON.stringify([
    delivery.revision,
    version,
    view.head_sha,
    view.target_sha,
    reviewId,
  ]);
  const changed =
    !!choice &&
    (!current ||
      choice.binding !== binding ||
      current.branch !== choice.session.branch ||
      current.workspace_path !== choice.session.workspace_path ||
      current.runtime !== choice.session.runtime);
  const waiting =
    pending &&
    !rows.some((h) => h.id === pending.id && (!pending.recall || h.state === 'recalled'));
  const locked = stale || busy || !!waiting;
  async function submit(recall?: DeliveryHandoff) {
    if (
      locked ||
      (recall
        ? !recallable.has(recall.state)
        : !canOffer || !choice || changed || candidates.stale || !!candidates.error)
    )
      return;
    const type = recall ? 'delivery.handoff.recall' : 'delivery.handoff.offer';
    const input = recall
      ? { handoff_id: recall.id }
      : {
          delivery_id: delivery.id,
          session_id: choice!.session.session_id,
          contract_version: version,
          expected_head: view.head_sha,
          expected_target: view.target_sha,
          ...(reviewId ? { review_id: reviewId } : {}),
          ...(decision && { decision_id: decision.id, decision_revision: decision.revision }),
        };
    const revision = recall?.revision ?? delivery.revision;
    const slot = 'pantheon.' + type + '.' + (recall?.id ?? delivery.id);
    const fingerprint = JSON.stringify([revision, input, recall ? null : rows[0]?.id]);
    const key = replayKey(slot, fingerprint, replay);
    setBusy(true);
    setFailure('');
    const result = await runCommand(type, input, revision, { idempotencyKey: key });
    if (result.ok) {
      const id = recall?.id ?? (result.value as DeliveryHandoff).id;
      if (id) setPending({ id, recall: !!recall });
      if (!recall) {
        setChoice(null);
        setPicking(false);
      }
    } else setFailure(failureText(result.error));
    if (
      result.ok ||
      !['ipc_failed', 'command_timeout', 'daemon_unavailable', 'transport_error'].includes(
        result.error.code,
      )
    ) {
      const saved = readStorage(slot);
      if (saved === JSON.stringify({ fingerprint, key })) writeStorage(slot, null);
      if (replay.current?.key === key) replay.current = null;
    }
    setBusy(false);
    reload();
    if (!recall && !result.ok) candidates.reload();
  }
  const title = t({ id: 'project.handoff.title', defaultMessage: 'Writer handoff' });
  const selectLabel = t({ id: 'project.handoff.session', defaultMessage: 'Receiving session' });
  const openSession = (id: string) =>
    useShell.getState().openProjectSession(delivery.project_id, id);
  if (
    !rows.length &&
    !canOffer &&
    (delivery.contract?.accepted || (view.stage !== 'writing' && view.stage !== 'fix'))
  )
    return null;
  return (
    <section className="dl-section" aria-label={title}>
      <header>
        <h3 className="pj-h2">{title}</h3>
      </header>
      {canOffer && !picking && (
        <button
          type="button"
          className="btn sm"
          disabled={locked}
          onClick={() => {
            setFailure('');
            setPicking(true);
          }}
        >
          {t({ id: 'project.handoff.pick', defaultMessage: 'Choose native writer session' })}
        </button>
      )}
      {!delivery.contract?.accepted && (view.stage === 'writing' || view.stage === 'fix') && (
        <p>
          {t({
            id: 'project.handoff.signFirst',
            defaultMessage: 'Accept a contract version to send a read-only handoff to the writer.',
          })}
        </p>
      )}
      {canOffer && picking && (
        <div className="dl-form">
          {candidates.error && <Failure error={candidates.error} onRetry={candidates.reload} />}
          {!candidates.data && !candidates.error && <Skeleton />}
          {candidates.data && (
            <div className="dl-wide pj-rf-fld">
              <span>{selectLabel}</span>
              <Select
                aria-label={selectLabel}
                value={current?.session_id ?? ''}
                disabled={busy || !candidates.data.length}
                options={[
                  {
                    value: '',
                    label: t({ id: 'project.delivery.choose', defaultMessage: 'Choose…' }),
                  },
                  ...candidates.data.map((c) => ({
                    value: c.session_id,
                    label: c.title + ' (' + runtimeName(c.runtime) + ') [' + c.session_id + ']',
                  })),
                ]}
                onChange={(id) => {
                  const session = candidates.data?.find((c) => c.session_id === id);
                  setChoice(session ? { session, binding } : null);
                  setFailure('');
                }}
              />
            </div>
          )}
          {candidates.data?.length === 0 && (
            <p className="dl-wide">
              {t(
                {
                  id: 'project.handoff.noCandidates',
                  defaultMessage:
                    'Open an eligible local {runtime} writer session on {branch} in this repository, then refresh.',
                },
                { runtime: runtimeName(delivery.writer), branch: delivery.branch },
              )}
            </p>
          )}
          {choice && (
            <div className="dl-wide">
              <p>
                {choice.session.title} {runtimeName(choice.session.runtime)}
              </p>
              <button
                type="button"
                className="btn sm"
                onClick={() => openSession(choice.session.session_id)}
              >
                {t({
                  id: 'project.handoff.previewSession',
                  defaultMessage: 'Inspect receiving session',
                })}
              </button>
              <p className="dl-route">
                <Sha refName={choice.session.branch} sha={view.head_sha} />
                <Flow />
                <Sha refName={delivery.target_branch} sha={view.target_sha} />
                <Place path={choice.session.workspace_path} className="dl-root" />
              </p>
              <p>{versionLabel(version)}</p>
              <ol>
                {delivery.contract?.criteria.map((criterion, index) => (
                  <li key={index}>{criterion}</li>
                ))}
              </ol>
              {delivery.contract?.focus && <p>{delivery.contract.focus}</p>}
              {reviewId && (
                <p>
                  {t(
                    {
                      id: 'project.handoff.priorReview',
                      defaultMessage: 'Requested changes from review {id}',
                    },
                    { id: reviewId },
                  )}
                </p>
              )}
              {current?.busy && (
                <p role="status">
                  {t({
                    id: 'project.handoff.busy',
                    defaultMessage: 'The session is busy. The handoff will wait in the queue.',
                  })}
                </p>
              )}
              <p>
                {t({
                  id: 'project.handoff.cost',
                  defaultMessage:
                    'Authorize one read-only turn asking this writer to accept or decline. The runtime may charge for the turn. Editing and commits require a separate action.',
                })}
              </p>
              {changed && (
                <p role="status">
                  {t({
                    id: 'project.handoff.changed',
                    defaultMessage:
                      'The delivery or receiving checkout changed. Choose the receiving session again to confirm the new snapshot.',
                  })}
                </p>
              )}
            </div>
          )}
          <div className="dl-wide pj-rf-row">
            {choice && (
              <button
                type="button"
                className="btn pri"
                disabled={locked || changed || !!candidates.stale || !!candidates.error}
                onClick={() => void submit()}
              >
                {t({ id: 'project.handoff.offer', defaultMessage: 'Send read-only handoff' })}
              </button>
            )}
            <button
              type="button"
              className="btn sm"
              disabled={busy}
              onClick={() => {
                setChoice(null);
                candidates.reload();
              }}
            >
              {t({ id: 'project.handoff.refresh', defaultMessage: 'Refresh receiving sessions' })}
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={busy}
              onClick={() => {
                setPicking(false);
                setChoice(null);
              }}
            >
              {t({ id: 'project.delivery.cancel', defaultMessage: 'Cancel' })}
            </button>
          </div>
        </div>
      )}
      {rows.map((h, i) =>
        i > 0 && !recallable.has(h.state) ? (
          <div className="dl-compact" key={h.id}>
            <b>{stateLabel(h.state)}</b>
            <Who runtime={h.runtime} />
            <Sha refName={h.branch} sha={h.expected_head} />
            {clock(h.reply_at ?? h.recalled_at ?? h.delivered_at ?? h.sent_at ?? h.requested_at)}
            <button
              type="button"
              className="btn sm"
              title={h.session_id}
              onClick={() => openSession(h.session_id)}
            >
              {t({ id: 'project.handoff.open', defaultMessage: 'Open receiving session' })}
            </button>
          </div>
        ) : (
          <div className="dl-section" key={h.id}>
            <header>
              <StateGlyph
                name={
                  h.state === 'accepted'
                    ? 'done'
                    : h.state === 'declined' || h.state === 'failed'
                      ? 'failed'
                      : h.state === 'recalled'
                        ? 'discarded'
                        : h.state === 'unknown' || h.state === 'unconfirmed'
                          ? 'reconciling'
                          : 'running'
                }
              />
              <b>{stateLabel(h.state)}</b>
              <Who runtime={h.runtime} />
              <span>{versionLabel(h.contract_version)}</span>
            </header>
            <div className="dl-route">
              <Sha refName={h.branch} sha={h.expected_head} />
              <Flow />
              <Sha refName={delivery.target_branch} sha={h.expected_target} />
              <Place path={h.workspace_path} className="dl-root" />
            </div>
            <Steps
              size="sm"
              label={t({ id: 'project.handoff.steps', defaultMessage: 'Handoff progress' })}
              steps={lifecycle(
                [h.requested_at, h.sent_at, h.delivered_at, h.reply_at],
                h.state === 'accepted'
                  ? 'done'
                  : h.state === 'declined' || h.state === 'failed'
                    ? 'bad'
                    : h.state === 'unknown' || h.state === 'unconfirmed'
                      ? 'unknown'
                      : h.state === 'recalled'
                        ? 'todo'
                        : 'now',
              ).map((step, i) => ({
                ...step,
                key: String(i),
                label:
                  i === 3 && h.reply
                    ? t(
                        {
                          id: 'project.handoff.replyStep',
                          defaultMessage: '{reply, select, accepted {Accepted} other {Declined}}',
                        },
                        { reply: h.reply },
                      )
                    : t(
                        {
                          id: 'project.handoff.step',
                          defaultMessage:
                            '{step, select, 0 {Requested} 1 {Sent} 2 {Received} other {Reply}}',
                        },
                        { step: i },
                      ),
              }))}
            />
            {h.recalled_at != null && (
              <p>
                {t(
                  { id: 'project.handoff.recalled', defaultMessage: 'Recalled on {date}' },
                  { date: when(h.recalled_at) },
                )}
              </p>
            )}
            {h.state === 'unknown' && (
              <p>
                {t({
                  id: 'project.handoff.unknown',
                  defaultMessage:
                    'Open the receiving session to check whether the message arrived.',
                })}
              </p>
            )}
            {h.recalled_at != null && h.sent_at != null && (
              <p>
                {t({
                  id: 'project.handoff.sentRecall',
                  defaultMessage:
                    'The receiving session may retain the message sent before recall.',
                })}
              </p>
            )}
            {h.reason && (
              <p>
                {t(
                  {
                    id: 'project.handoff.reason',
                    defaultMessage:
                      '{reason, select, writer_unavailable {Waiting for the writer runtime to connect.} runtime_held {The writer runtime is paused.} project_budget {Waiting for available project budget.} writer_capacity {Waiting for a free writer slot.} writer_busy {Waiting for this session to finish its current turn.} handoff_workspace_changed {The receiving checkout changed. Inspect the session and select the checkout again.} handoff_writer_unavailable {The selected writer session is unavailable.} handoff_stage_changed {The delivery stage changed. Inspect the current next step.} revision_conflict {The approved snapshot changed. Check the current contract and commits.} handoff_preflight_failed {The receiving session could not be verified. Inspect the checkout before offering again.} handoff_not_assigned {The read-only turn could not be assigned.} native_delivery_unknown {The runtime could not confirm delivery.} native_rejected {The runtime rejected the turn.} no_explicit_reply {The turn ended without an explicit accept or decline reply.} native_turn_failed {The native turn failed. Inspect the receiving session.} original_turn_unavailable {The original turn is unavailable.} other {{detail}}}',
                  },
                  { reason: h.reason, detail: reasonText(h.reason) },
                )}
              </p>
            )}
            <div className="pj-rf-row">
              <button
                type="button"
                className="btn sm"
                title={h.session_id}
                onClick={() => openSession(h.session_id)}
              >
                {t({ id: 'project.handoff.open', defaultMessage: 'Open receiving session' })}
              </button>
              {recallable.has(h.state) && (
                <button
                  type="button"
                  className="btn sm"
                  disabled={locked}
                  onClick={() => void submit(h)}
                >
                  {t({ id: 'project.handoff.recall', defaultMessage: 'Recall handoff' })}
                </button>
              )}
            </div>
          </div>
        ),
      )}
      {waiting && (
        <p role="status">
          {t({
            id: 'project.handoff.waiting',
            defaultMessage: 'Waiting for the stored handoff receipt.',
          })}
        </p>
      )}
      {failure && <p role="alert">{failure}</p>}
    </section>
  );
}
