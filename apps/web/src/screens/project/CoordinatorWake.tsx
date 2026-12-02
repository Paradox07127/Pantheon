import { useEffect, useState } from 'react';
import type {
  DeliveryCoordinator,
  DeliveryCoordinatorBatch,
  DeliveryCoordinatorRuntimeView,
} from '@pantheon/domain';
import { Select } from '../../components/Select';
import { Failure, Skeleton } from '../../components/PanelBoundary';
import { runtimeName } from '../../components/RuntimeGlyph';
import { runCommand } from '../../data/commands';
import { failureText, reasonText } from '../../data/needs-you';
import { useProjectQuery } from '../../data/project-read';
import { useShell } from '../../store';
import { t } from '../../i18n';
import { dayText } from '../../lib/time-text';
import { Digest } from './delivery-visuals';

const wakes = new Set([
  'delivery.coordinator.updated',
  'delivery.coordinator.bound',
  'delivery.coordinator.policy_changed',
  'delivery.coordinator.batch.queued',
  'delivery.coordinator.batch.sending',
  'delivery.coordinator.batch.delivered',
  'delivery.coordinator.batch.acknowledged',
  'delivery.coordinator.batch.unknown',
  'delivery.coordinator.batch.failed',
  'delivery.coordinator.batch.cancelled',
  'delivery.inbox.changed',
  'turn.completed',
  'workflow.policy_changed',
]);
const valid = (v: unknown) =>
  !!v &&
  typeof v === 'object' &&
  'binding' in v &&
  'policy' in v &&
  'batches' in v &&
  Array.isArray(v.batches) &&
  'runtimes' in v &&
  Array.isArray(v.runtimes);
const day = 86400000;
const stamp = (at: number) => dayText(at, Date.now(), { time: true });
const localDate = (at: number) => {
  const d = new Date(at);
  return new Date(at - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
const minutes = (s: string) =>
  /^([01]\d|2[0-3]):[0-5]\d$/.test(s) ? Number(s.slice(0, 2)) * 60 + Number(s.slice(3)) : NaN;
const clock = (n: number | undefined) =>
  n == null
    ? ''
    : String(Math.floor(n / 60)).padStart(2, '0') + ':' + String(n % 60).padStart(2, '0');
const wakeReason = (reason: string) =>
  t(
    {
      id: 'project.coordinator.waitReason',
      defaultMessage:
        '{reason, select, coordinator_missing {Create a coordinator first.} binding_missing {Bind a dedicated read-only session.} wake_disabled {Automatic wake is off.} authorization_expired {The wake authorization expired.} binding_changed {The receiving session or scope changed. Authorize again for the current binding.} quiet_hours {Waiting for quiet hours to end.} daily_limit {The daily native turn allowance has been used.} minimum_interval {Waiting for the next allowed batch time.} project_budget_exhausted {Waiting for available project budget.} project_budget_history_incomplete {Budget history is incomplete. Reset the project budget before authorizing more turns.} runtime_held {The runtime is paused.} runtime_capacity {Waiting for a free runtime slot.} receiver_busy {The receiving session is busy.} receiver_unavailable {The receiving session is unavailable.} awaiting_receipt {Waiting for the current batch receipt.} no_open_decisions {No new open decisions to send.} coordinator_no_ack {The native turn finished without an explicit coordinator acknowledgement.} native_delivery_unknown {The runtime did not confirm delivery.} native_turn_failed {The native turn failed.} native_rejected {The runtime rejected this turn.} user_cancelled {Closed by the user.} policy_changed {The wake authorization changed.} decisions_changed {The frozen decision list changed.} other {{detail}}}',
    },
    { reason, detail: reasonText(reason) },
  );
const batchLabel = (state: DeliveryCoordinatorBatch['state']) =>
  t(
    {
      id: 'project.coordinator.batchState',
      defaultMessage:
        '{state, select, queued {Batch queued} sending {Native send started} delivered {Runtime received, awaiting coordinator acknowledgement} acknowledged {Coordinator acknowledged this batch} unknown {Batch delivery needs verification} failed {Batch failed} cancelled {Batch cancelled} other {Unknown state}}',
    },
    { state },
  );

export function CoordinatorWake({
  projectId,
  coordinator,
}: {
  projectId: string;
  coordinator: DeliveryCoordinator;
}) {
  const read = useProjectQuery<DeliveryCoordinatorRuntimeView>(
    'project.delivery_coordinator',
    projectId,
    valid,
    undefined,
    { kinds: wakes },
  );
  const data = read.read;
  const binding = data?.binding;
  const policy = data?.policy;
  const [runtime, setRuntime] = useState('');
  const [rebind, setRebind] = useState<number | null>(null);
  const bindingChanged = rebind !== null && rebind !== binding?.revision;
  const [draft, setDraft] = useState<{
    binding: number;
    scope: number;
    revision: number | null;
    deadline: string;
    count: string;
    interval: string;
    start: string;
    end: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pending, setPending] = useState<{
    kind: 'bind' | 'policy' | 'batch';
    id: string;
    revision: number;
  } | null>(null);
  const pendingRow =
    pending?.kind === 'bind'
      ? binding
      : pending?.kind === 'policy'
        ? policy
        : data?.batches.find((b) => b.id === pending?.id);
  const waiting =
    !!pending &&
    (!pendingRow || pendingRow.id !== pending.id || pendingRow.revision < pending.revision);
  const locked = busy || waiting || read.stale || !!read.error || !data;
  const expiry = draft ? new Date(draft.deadline).getTime() : NaN;
  const count = Number(draft?.count),
    interval = Number(draft?.interval);
  const quietValid =
    draft &&
    ((!draft.start && !draft.end) ||
      (Number.isFinite(minutes(draft.start)) &&
        Number.isFinite(minutes(draft.end)) &&
        draft.start !== draft.end));
  const matches =
    !!draft &&
    !!binding &&
    draft.binding === binding.generation &&
    draft.scope === coordinator.scope_generation &&
    draft.revision === (policy?.revision ?? null);
  const canEnable =
    !locked &&
    matches &&
    !!quietValid &&
    Number.isInteger(count) &&
    count >= 1 &&
    count <= 12 &&
    Number.isInteger(interval) &&
    interval >= 5 &&
    interval <= 3600 &&
    expiry > Date.now() &&
    expiry <= Date.now() + 7 * day;
  const polling =
    !!data?.batches.some(
      (b) => b.state === 'queued' || b.state === 'sending' || b.state === 'delivered',
    ) || !!policy?.enabled;
  useEffect(() => {
    if (!polling) return;
    const tick = setInterval(() => {
      if (document.visibilityState === 'visible') read.reload();
    }, 5000);
    return () => clearInterval(tick);
  }, [polling, read.reload]);
  const edit = () => {
    if (binding)
      setDraft({
        binding: binding.generation,
        scope: coordinator.scope_generation,
        revision: policy?.revision ?? null,
        deadline: localDate(Date.now() + day),
        count: String(policy?.max_turns_per_day ?? 1),
        interval: String(policy?.min_interval_seconds ?? 300),
        start: clock(policy?.quiet_start_utc),
        end: clock(policy?.quiet_end_utc),
      });
  };
  async function act(
    kind: 'bind' | 'enable' | 'disable' | 'cancel',
    batch?: DeliveryCoordinatorBatch,
  ) {
    if (
      locked ||
      (kind === 'enable' && (!canEnable || expiry <= Date.now())) ||
      (kind === 'bind' && (bindingChanged || !data?.runtimes.includes(runtime))) ||
      (kind === 'disable' && !policy?.enabled) ||
      (kind === 'cancel' && (!batch || !['queued', 'unknown'].includes(batch.state)))
    )
      return;
    setBusy(true);
    setError('');
    const result =
      kind === 'bind'
        ? await runCommand(
            'delivery.coordinator.bind',
            { project_id: projectId, runtime },
            binding?.revision ?? null,
          )
        : kind === 'cancel'
          ? await runCommand(
              'delivery.coordinator.batch.cancel',
              { project_id: projectId, batch_id: batch!.id },
              batch!.revision,
            )
          : await runCommand(
              'delivery.coordinator.policy',
              {
                project_id: projectId,
                settings:
                  kind === 'disable'
                    ? null
                    : {
                        expected_binding_generation: draft!.binding,
                        expected_scope_generation: draft!.scope,
                        expires_at: expiry,
                        max_turns_per_day: count,
                        min_interval_seconds: interval,
                        ...(draft?.start && {
                          quiet_start_utc: minutes(draft.start),
                          quiet_end_utc: minutes(draft.end),
                        }),
                      },
              },
              kind === 'enable' ? draft!.revision : policy!.revision,
            );
    if (result.ok) {
      const row = result.value as { id?: string; revision?: number } | null;
      if (row?.id && typeof row.revision === 'number')
        setPending({
          kind: kind === 'bind' ? 'bind' : kind === 'cancel' ? 'batch' : 'policy',
          id: row.id,
          revision: row.revision,
        });
      if (kind === 'bind') {
        setRuntime('');
        setRebind(null);
      }
      setDraft(null);
    } else setError(failureText(result.error));
    setBusy(false);
    read.reload();
  }
  const runtimeLabel = t({
    id: 'project.coordinator.receiverRuntime',
    defaultMessage: 'Coordinator runtime',
  });
  const title = t({ id: 'project.coordinator.batchTitle', defaultMessage: 'Wake batches' });
  return (
    <section className="dl-section" aria-label={title}>
      <header>
        <h3 className="pj-h2">{title}</h3>
      </header>
      <div>
        <button type="button" className="btn sm" onClick={read.reload}>
          {t({ id: 'project.coordinator.refreshWake', defaultMessage: 'Refresh wake receipts' })}
        </button>
      </div>
      {read.error && <Failure error={read.error} onRetry={read.reload} />}
      {!data && !read.error && <Skeleton />}
      {data && (
        <>
          <p>
            {policy?.enabled &&
            policy.expires_at > Date.now() &&
            policy.scope_generation === coordinator.scope_generation &&
            policy.binding_generation === binding?.generation
              ? t({
                  id: 'project.coordinator.enabled',
                  defaultMessage: 'Limited automatic wake enabled',
                })
              : t({
                  id: 'project.coordinator.inboxOnly',
                  defaultMessage: 'Inbox only. Automatic wake is off.',
                })}
          </p>
          {binding && (
            <div>
              <p>
                {coordinator.name} {runtimeName(binding.runtime)}
              </p>
              <p>
                {t(
                  {
                    id: 'project.coordinator.bound',
                    defaultMessage: 'Session binding v{generation}, created {at}',
                  },
                  { generation: binding.generation, at: stamp(binding.created_at) },
                )}
              </p>
              <div className="pj-rf-row">
                <button
                  type="button"
                  className="btn sm"
                  onClick={() =>
                    useShell.getState().openProjectSession(projectId, binding.session_id)
                  }
                >
                  {t({
                    id: 'project.coordinator.openSession',
                    defaultMessage: 'Open coordinator session',
                  })}
                </button>
                {!rebind && (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={locked}
                    onClick={() => setRebind(binding.revision)}
                  >
                    {t({
                      id: 'project.coordinator.rebind',
                      defaultMessage: 'Change coordinator binding',
                    })}
                  </button>
                )}
              </div>
            </div>
          )}
          {(!binding || rebind) && (
            <div className="dl-form">
              <div className="pj-rf-fld dl-wide">
                <span>{runtimeLabel}</span>
                <Select
                  aria-label={runtimeLabel}
                  value={runtime}
                  options={[
                    {
                      value: '',
                      label: t({ id: 'project.delivery.choose', defaultMessage: 'Choose…' }),
                    },
                    ...data.runtimes.map((r) => ({ value: r, label: runtimeName(r) })),
                  ]}
                  onChange={setRuntime}
                  disabled={locked}
                />
              </div>
              <p className="dl-wide">
                {data.runtimes.length
                  ? t({
                      id: 'project.coordinator.bindScope',
                      defaultMessage:
                        'Create a dedicated, read-only session for this coordinator. Rebinding ends its previous wake authorization.',
                    })
                  : t({
                      id: 'project.coordinator.noRuntime',
                      defaultMessage:
                        'No runtime supports the required read-only coordinator session. The inbox remains available.',
                    })}
              </p>
              <div className="pj-rf-row dl-wide">
                <button
                  type="button"
                  className="btn"
                  disabled={locked || bindingChanged || !data.runtimes.includes(runtime)}
                  onClick={() => void act('bind')}
                >
                  {t({
                    id: 'project.coordinator.bind',
                    defaultMessage: 'Bind coordinator session',
                  })}
                </button>
                {bindingChanged && (
                  <p role="alert">
                    {t({
                      id: 'project.coordinator.bindingChanged',
                      defaultMessage:
                        'The receiving session changed. Reopen the binding form to continue.',
                    })}
                  </p>
                )}
                {rebind && (
                  <button type="button" className="btn sm" onClick={() => setRebind(null)}>
                    {t({ id: 'project.delivery.cancel', defaultMessage: 'Cancel' })}
                  </button>
                )}
              </div>
            </div>
          )}
          {policy && (
            <p>
              {t(
                {
                  id: 'project.coordinator.allowance',
                  defaultMessage:
                    'Authorization v{revision}: up to {count} native turns per UTC day, at least {interval} seconds apart, until {at}.',
                },
                {
                  revision: policy.revision,
                  count: policy.max_turns_per_day,
                  interval: policy.min_interval_seconds,
                  at: stamp(policy.expires_at),
                },
              )}
              {policy.quiet_start_utc != null &&
                policy.quiet_end_utc != null &&
                ' ' +
                  t(
                    {
                      id: 'project.coordinator.quietRange',
                      defaultMessage: 'Quiet hours: {start} to {end} UTC.',
                    },
                    { start: clock(policy.quiet_start_utc), end: clock(policy.quiet_end_utc) },
                  )}
            </p>
          )}
          {data.wait_reason && data.wait_reason !== 'wake_disabled' && (
            <p role="status">{wakeReason(data.wait_reason)}</p>
          )}
          <div className="pj-rf-row">
            {binding && !draft && (
              <button type="button" className="btn" disabled={locked} onClick={edit}>
                {t({ id: 'project.coordinator.setupWake', defaultMessage: 'Set up limited wake' })}
              </button>
            )}
            {policy?.enabled && (
              <button
                type="button"
                className="btn sm"
                disabled={locked}
                onClick={() => void act('disable')}
              >
                {t({
                  id: 'project.coordinator.disableWake',
                  defaultMessage: 'Revoke wake authorization',
                })}
              </button>
            )}
          </div>
          {draft && (
            <form
              className="dl-form"
              onSubmit={(e) => {
                e.preventDefault();
                void act('enable');
              }}
            >
              <p className="dl-wide">
                {t(
                  {
                    id: 'project.coordinator.wakeScope',
                    defaultMessage:
                      'Authorize {name} to read batches of open decisions. Native turns may consume provider quota. Acknowledging a batch leaves user decisions open.',
                  },
                  { name: coordinator.name },
                )}
              </p>
              <label className="pj-rf-fld">
                {t({
                  id: 'project.coordinator.deadline',
                  defaultMessage: 'Wake authorization deadline',
                })}
                <input
                  type="datetime-local"
                  className="inp"
                  min={localDate(Date.now())}
                  max={localDate(Date.now() + 7 * day)}
                  value={draft.deadline}
                  onChange={(e) => setDraft({ ...draft, deadline: e.target.value })}
                />
              </label>
              <label className="pj-rf-fld">
                {t({
                  id: 'project.coordinator.daily',
                  defaultMessage: 'Maximum turns per UTC day',
                })}
                <input
                  className="inp"
                  type="number"
                  step={1}
                  min={1}
                  max={12}
                  value={draft.count}
                  onChange={(e) => setDraft({ ...draft, count: e.target.value })}
                />
              </label>
              <label className="pj-rf-fld">
                {t({
                  id: 'project.coordinator.interval',
                  defaultMessage: 'Minimum batch interval (seconds)',
                })}
                <input
                  className="inp"
                  type="number"
                  step={1}
                  min={5}
                  max={3600}
                  value={draft.interval}
                  onChange={(e) => setDraft({ ...draft, interval: e.target.value })}
                />
              </label>
              <label className="pj-rf-fld">
                {t({
                  id: 'project.coordinator.quietStart',
                  defaultMessage: 'Quiet hours start (UTC, optional)',
                })}
                <input
                  className="inp"
                  type="time"
                  value={draft.start}
                  onChange={(e) => setDraft({ ...draft, start: e.target.value })}
                />
              </label>
              <label className="pj-rf-fld">
                {t({
                  id: 'project.coordinator.quietEnd',
                  defaultMessage: 'Quiet hours end (UTC, optional)',
                })}
                <input
                  className="inp"
                  type="time"
                  value={draft.end}
                  onChange={(e) => setDraft({ ...draft, end: e.target.value })}
                />
              </label>
              {!matches && (
                <p className="dl-wide" role="status">
                  {t({
                    id: 'project.coordinator.policyChanged',
                    defaultMessage:
                      'The binding, scope or policy changed. Reopen the authorization to check the current scope.',
                  })}
                </p>
              )}
              <div className="pj-rf-row dl-wide">
                <button type="submit" className="btn pri" disabled={!canEnable}>
                  {t({
                    id: 'project.coordinator.enableWake',
                    defaultMessage: 'Authorize limited wake',
                  })}
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={busy}
                  onClick={() => setDraft(null)}
                >
                  {t({ id: 'project.delivery.cancel', defaultMessage: 'Cancel' })}
                </button>
              </div>
            </form>
          )}
          {data.batches.map((b) => (
            <article className="dl-section" key={b.id} aria-label={b.id}>
              <header>
                <b>{batchLabel(b.state)}</b>
                <span>{runtimeName(b.runtime)}</span>
              </header>
              <p>
                <Digest value={b.id} />
              </p>
              <p>
                {t(
                  {
                    id: 'project.coordinator.frozen',
                    defaultMessage: 'Queued {at}, binding v{binding}, policy v{policy}.',
                  },
                  {
                    at: stamp(b.created_at),
                    binding: b.binding_generation,
                    policy: b.policy_revision,
                  },
                )}
              </p>
              {b.sent_at != null && (
                <p>
                  {t(
                    {
                      id: 'project.handoff.sent',
                      defaultMessage: 'Native send attempted on {date}',
                    },
                    { date: stamp(b.sent_at) },
                  )}
                </p>
              )}
              {b.delivered_at != null && (
                <p>
                  {t(
                    {
                      id: 'project.handoff.received',
                      defaultMessage: 'Runtime confirmed receipt on {date}',
                    },
                    { date: stamp(b.delivered_at) },
                  )}
                </p>
              )}
              {b.acknowledged_at != null && (
                <p>
                  {t(
                    {
                      id: 'project.coordinator.ack',
                      defaultMessage: 'Coordinator acknowledged the batch on {at}.',
                    },
                    { at: stamp(b.acknowledged_at) },
                  )}
                </p>
              )}
              {b.reason && <p>{wakeReason(b.reason)}</p>}
              {b.state === 'unknown' && (
                <p>
                  {t({
                    id: 'project.coordinator.unknown',
                    defaultMessage:
                      'Check the original session. Delivery is unconfirmed and the batch will not be sent again automatically.',
                  })}
                </p>
              )}
              <details>
                <summary>
                  {t(
                    {
                      id: 'project.coordinator.batchItems',
                      defaultMessage: 'Frozen decisions ({count})',
                    },
                    { count: b.decision_ids.length },
                  )}
                </summary>
                <p>
                  <Digest value={b.batch_hash} />
                </p>
                <p>
                  <Digest value={b.turn_id} />
                </p>
                <ul>
                  {b.decision_ids.map((id) => (
                    <li key={id}>
                      <code>{id}</code>
                    </li>
                  ))}
                </ul>
              </details>
              <div className="pj-rf-row">
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => useShell.getState().openProjectSession(projectId, b.session_id)}
                >
                  {t({ id: 'project.coordinator.openBatch', defaultMessage: 'Open batch session' })}
                </button>
                {(b.state === 'queued' || b.state === 'unknown') && (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={locked}
                    onClick={() => void act('cancel', b)}
                  >
                    {b.state === 'queued'
                      ? t({
                          id: 'project.coordinator.cancelBatch',
                          defaultMessage: 'Cancel queued batch',
                        })
                      : t({
                          id: 'project.coordinator.closeUnknown',
                          defaultMessage: 'Close verification for this batch',
                        })}
                  </button>
                )}
              </div>
            </article>
          ))}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
