import { useState } from 'react';
import type {
  DeliveryCoordinator,
  DeliveryInboxDecision,
  DeliveryInboxView,
} from '@pantheon/domain';
import type { DeliveryView } from '@pantheon/protocol';
import { Select } from '../../components/Select';
import { Failure, Skeleton } from '../../components/PanelBoundary';
import { runCommand } from '../../data/commands';
import { failureText, reasonText } from '../../data/needs-you';
import { useProjectQuery, REPOSITORY_KINDS } from '../../data/project-read';
import { t } from '../../i18n';
import { useShell } from '../../store';
import { dayText } from '../../lib/time-text';
import { DeliveryWatch } from './DeliveryWatch';
import { DeliveryWriterHandoff } from './DeliveryWriterHandoff';
import { CoordinatorWake } from './CoordinatorWake';
import { ReviewReceipt } from './BranchReview';
import { runtimeName } from '../../components/RuntimeGlyph';

const events = new Set([
  ...REPOSITORY_KINDS,
  'delivery.inbox.changed',
  'delivery.coordinator.updated',
]);
const valid = (v: unknown) =>
  !!v && typeof v === 'object' && 'items' in v && Array.isArray(v.items) && 'coordinator' in v;
const statusText = (status: string) =>
  t(
    {
      id: 'project.coordinator.status',
      defaultMessage:
        '{status, select, open {Needs a decision} done {Handled} superseded {Superseded} other {All decisions}}',
    },
    { status },
  );
const kindText = (kind: DeliveryInboxDecision['kind']) =>
  t(
    {
      id: 'project.coordinator.kind',
      defaultMessage:
        '{kind, select, choose_writer {Choose a writer} authorize_watch {Authorize review after a commit} watch_blocked {Commit watch stopped} delivery_unknown {Verify delivery to the runtime} writer_declined {Writer declined} writer_unconfirmed {Writer reply unconfirmed} review_failed {Review failed} gate_failed {Landing gate failed} landing_blocked {Landing is blocked} ready_to_land {Check landing requirements} other {Delivery decision}}',
    },
    { kind },
  );
const when = (at: number) => dayText(at, Date.now(), { time: true });

export function CoordinatorProfile({
  profile,
  projectId,
  deliveries,
  locked,
  reload,
}: {
  profile: DeliveryCoordinator | null;
  projectId: string;
  deliveries: DeliveryView[];
  locked: boolean;
  reload: () => void;
}) {
  const [draft, setDraft] = useState<{
    revision: number | null;
    name: string;
    scope: 'project' | 'deliveries';
    ids: string[];
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<number | null | undefined>(undefined);
  const [error, setError] = useState('');
  const revision = profile?.revision ?? null;
  const editing = !!draft || !profile;
  const current = draft ?? { revision, name: '', scope: 'project' as const, ids: [] };
  const set = (change: Partial<typeof current>) => setDraft({ ...current, ...change });
  const disabled = locked || busy || saved === revision;
  const conflict = current.revision !== revision;
  const ready =
    !disabled &&
    !conflict &&
    !!current.name.trim() &&
    current.name.trim().length <= 100 &&
    current.ids.length <= 100 &&
    (current.scope === 'project' || current.ids.length > 0);
  async function save() {
    if (!ready) return;
    setBusy(true);
    setError('');
    const result = await runCommand(
      'delivery.coordinator.set',
      {
        project_id: projectId,
        name: current.name.trim(),
        delivery_ids: current.scope === 'project' ? null : current.ids,
      },
      current.revision,
    );
    if (result.ok) {
      setSaved(revision);
      setDraft(null);
    } else setError(failureText(result.error));
    setBusy(false);
    reload();
  }
  const project = t({ id: 'project.coordinator.wholeProject', defaultMessage: 'Entire project' });
  const selected = t({
    id: 'project.coordinator.selectedWork',
    defaultMessage: 'Selected deliveries',
  });
  const scope = t({ id: 'project.coordinator.scope', defaultMessage: 'Inbox scope' });
  return (
    <div className="dl-section">
      {profile && (
        <header>
          <h3 className="pj-h2">{profile.name}</h3>
          <span>{profile.delivery_ids === null ? project : selected}</span>
        </header>
      )}
      {profile?.delivery_ids && (
        <p>
          {profile.delivery_ids
            .map((id) => deliveries.find((v) => v.delivery.id === id)?.delivery.title ?? id)
            .join(', ')}
        </p>
      )}
      {profile && !editing && (
        <div>
          <button
            type="button"
            className="btn sm"
            disabled={disabled}
            onClick={() => {
              setError('');
              setDraft({
                revision,
                name: profile.name,
                scope: profile.delivery_ids === null ? 'project' : 'deliveries',
                ids: profile.delivery_ids ?? [],
              });
            }}
          >
            {t({ id: 'project.coordinator.edit', defaultMessage: 'Edit coordinator' })}
          </button>
        </div>
      )}
      {editing && (
        <form
          className="dl-form"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <label className="dl-wide pj-rf-fld">
            {t({ id: 'project.coordinator.name', defaultMessage: 'Coordinator name' })}
            <input
              className="inp"
              value={current.name}
              maxLength={100}
              disabled={disabled}
              onChange={(e) => set({ name: e.target.value })}
            />
          </label>
          <div className="dl-wide pj-rf-fld">
            <span>{scope}</span>
            <Select
              aria-label={scope}
              value={current.scope}
              options={[
                { value: 'project', label: project },
                { value: 'deliveries', label: selected },
              ]}
              onChange={(v) => set({ scope: v })}
              disabled={disabled}
            />
          </div>
          {current.scope === 'deliveries' && (
            <fieldset className="dl-wide">
              <legend>{selected}</legend>
              {deliveries.map((v) => (
                <label key={v.delivery.id} className="pj-rf-row">
                  <input
                    type="checkbox"
                    checked={current.ids.includes(v.delivery.id)}
                    disabled={
                      disabled ||
                      (current.ids.length >= 100 && !current.ids.includes(v.delivery.id))
                    }
                    onChange={(e) =>
                      set({
                        ids: e.target.checked
                          ? [...current.ids, v.delivery.id]
                          : current.ids.filter((id) => id !== v.delivery.id),
                      })
                    }
                  />
                  {v.delivery.title} <code>{v.delivery.id}</code>
                </label>
              ))}
            </fieldset>
          )}
          {profile && (
            <p className="dl-wide">
              {t({
                id: 'project.coordinator.scopeChange',
                defaultMessage:
                  'Changing the inbox scope invalidates its previous wake authorization.',
              })}
            </p>
          )}
          {conflict && (
            <p role="alert">
              {t({
                id: 'project.coordinator.profileChanged',
                defaultMessage:
                  'The coordinator changed. Reopen the editor to use the current revision.',
              })}
            </p>
          )}
          <div className="pj-rf-row dl-wide">
            <button type="submit" className="btn" disabled={!ready}>
              {t({ id: 'project.coordinator.save', defaultMessage: 'Save coordinator' })}
            </button>
            {profile && (
              <button
                className="btn sm"
                type="button"
                disabled={busy}
                onClick={() => setDraft(null)}
              >
                {t({ id: 'project.delivery.cancel', defaultMessage: 'Cancel' })}
              </button>
            )}
          </div>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

export function CoordinatorDecision({
  item,
  view,
  locked,
  deliveryStale,
  reload,
}: {
  item: DeliveryInboxDecision;
  view: DeliveryView | undefined;
  locked: boolean;
  deliveryStale: boolean;
  reload: () => void;
}) {
  const [active, setActive] = useState<{
    kind: 'offer_handoff' | 'arm_watch';
    revision: number;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [inspectReview, setInspectReview] = useState(false);
  const [submitted, setSubmitted] = useState<'read' | 'done' | null>(null);
  const waiting =
    (submitted === 'read' && item.read_at == null) ||
    (submitted === 'done' && item.status === 'open');
  const disabled = locked || busy || waiting;
  async function change(action: 'read' | 'done') {
    if (disabled || (action === 'read' ? item.read_at != null : item.status !== 'open')) return;
    setBusy(true);
    setError('');
    const result = await runCommand(
      action === 'read' ? 'delivery.inbox.read' : 'delivery.inbox.done',
      { project_id: item.project_id, decision_id: item.id },
      item.revision,
    );
    if (result.ok) setSubmitted(action);
    else setError(failureText(result.error));
    setBusy(false);
    reload();
  }
  const caller = () => useShell.getState().openProjectDelivery(item.project_id, item.delivery_id);
  const matches =
    !deliveryStale &&
    !!view &&
    view.delivery.id === item.delivery_id &&
    (view.delivery.contract?.version ?? 0) === item.contract_version &&
    view.head_sha === item.head_sha &&
    view.target_sha === item.target_sha;
  const action =
    active &&
    item.status === 'open' &&
    active.revision === item.revision &&
    item.actions.includes(active.kind) &&
    matches
      ? active.kind
      : null;
  return (
    <article className="dl-section" aria-label={item.title}>
      <header>
        <b>{item.title}</b>
        <span>{kindText(item.kind)}</span>
        <span>{statusText(item.status)}</span>
      </header>
      <p>
        {item.read_at != null
          ? t(
              { id: 'project.coordinator.userRead', defaultMessage: 'Read by you on {at}' },
              { at: when(item.read_at) },
            )
          : t({ id: 'project.coordinator.unread', defaultMessage: 'Unread by you' })}
      </p>
      {item.next_actor && (
        <p>
          {t(
            { id: 'project.delivery.next', defaultMessage: 'Next: {actor}' },
            {
              actor:
                item.next_actor === 'user'
                  ? t({ id: 'project.delivery.you', defaultMessage: 'You' })
                  : item.next_actor,
            },
          )}
        </p>
      )}
      <p>
        <code>{item.root}</code>
      </p>
      <p>
        <code>
          {item.branch} {item.head_sha ?? '—'}
        </code>{' '}
        →{' '}
        <code>
          {item.target_branch} {item.target_sha ?? '—'}
        </code>
      </p>
      <p>
        {t(
          { id: 'project.delivery.contractVersion', defaultMessage: 'Contract v{version}' },
          { version: item.contract_version },
        )}
      </p>
      {item.reason && <p>{reasonText(item.reason)}</p>}
      <details>
        <summary>
          {t({ id: 'project.coordinator.source', defaultMessage: 'Decision source and receipts' })}
        </summary>
        <p>
          <code>{item.id}</code>
        </p>
        <p>
          <code>
            {item.source_table} / {item.source_id} v{item.source_revision}
          </code>
        </p>
        {item.base_sha && (
          <p>
            <code>{item.base_sha}</code>
          </p>
        )}
        <p>
          {t(
            {
              id: 'project.coordinator.roles',
              defaultMessage: 'Writer {writer}, reviewer {reviewer}.',
            },
            { writer: runtimeName(item.writer), reviewer: runtimeName(item.reviewer) },
          )}
        </p>
        {Object.entries({
          session: item.session_id,
          review: item.review_id,
          handoff: item.handoff_id,
          watch: item.watch_id,
          dispatch: item.dispatch_id,
          landing: item.landing_id,
          adoption: item.adoption_id,
          evidence: item.evidence_id,
        })
          .filter(([, id]) => id)
          .map(([type, id]) => (
            <p key={type}>
              {t(
                {
                  id: 'project.coordinator.ref',
                  defaultMessage:
                    '{type, select, session {Session} review {Review} handoff {Writer handoff} watch {Commit watch} dispatch {Review dispatch} landing {Landing} adoption {Strategy adoption} other {Evaluation evidence}}',
                },
                { type },
              )}{' '}
              <code>{id}</code>
            </p>
          ))}
        {item.review_id && (
          <div>
            <button
              type="button"
              className="btn sm"
              aria-expanded={inspectReview}
              onClick={() => setInspectReview(!inspectReview)}
            >
              {t({
                id: 'project.coordinator.reviewReceipt',
                defaultMessage: 'Inspect source review',
              })}
            </button>
            {inspectReview && <ReviewReceipt id={item.review_id} root={item.root} />}
          </div>
        )}
        {item.landing_id &&
          view?.landings
            .find((row) => row.id === item.landing_id)
            ?.gate_results.map((gate, index) => (
              <details key={index}>
                <summary>{gate.name}</summary>
                <pre>{gate.output}</pre>
              </details>
            ))}
        {item.resolved_by && (
          <p>
            {t(
              {
                id: 'project.coordinator.resolved',
                defaultMessage:
                  'Handled by {type, select, user {the user} handoff {a writer handoff} other {a commit watch}} on {at}. Receipt {receipt}.',
              },
              {
                type: item.resolved_by.kind,
                at: when(item.resolved_by.at),
                receipt: item.resolved_by.command_id,
              },
            )}
          </p>
        )}
        {item.superseded_at != null && (
          <p>
            {t(
              {
                id: 'project.coordinator.superseded',
                defaultMessage: 'Superseded on {at}. Replacement: {id}.',
              },
              { at: when(item.superseded_at), id: item.superseded_by ?? '—' },
            )}
          </p>
        )}
      </details>
      <div className="pj-rf-row">
        <button className="btn sm" type="button" onClick={caller}>
          {t({ id: 'project.coordinator.openDelivery', defaultMessage: 'Open source delivery' })}
        </button>
        {item.session_id && (
          <button
            className="btn sm"
            type="button"
            onClick={() =>
              useShell.getState().openProjectSession(item.project_id, item.session_id!)
            }
          >
            {t({ id: 'project.handoff.open', defaultMessage: 'Open receiving session' })}
          </button>
        )}
        {item.read_at == null && (
          <button
            className="btn sm"
            type="button"
            disabled={disabled}
            onClick={() => void change('read')}
          >
            {t({ id: 'project.watch.markRead', defaultMessage: 'Mark as read' })}
          </button>
        )}
        {item.status === 'open' && (
          <button
            className="btn sm"
            type="button"
            disabled={disabled}
            onClick={() => void change('done')}
          >
            {t({ id: 'project.coordinator.done', defaultMessage: 'Mark as handled' })}
          </button>
        )}
        {item.status === 'open' &&
          item.actions.map((kind) => (
            <button
              type="button"
              className="btn"
              key={kind}
              disabled={disabled || !matches}
              onClick={() => setActive(action === kind ? null : { kind, revision: item.revision })}
            >
              {kind === 'offer_handoff'
                ? t({
                    id: 'project.coordinator.previewHandoff',
                    defaultMessage: 'Preview writer handoff',
                  })
                : t({
                    id: 'project.coordinator.previewWatch',
                    defaultMessage: 'Preview commit watch',
                  })}
            </button>
          ))}
      </div>
      {view && action === 'offer_handoff' && (
        <DeliveryWriterHandoff
          key={item.id + item.revision}
          view={view}
          decision={item}
          stale={disabled}
          reload={reload}
        />
      )}
      {view && action === 'arm_watch' && (
        <DeliveryWatch
          key={item.id + item.revision}
          view={view}
          decision={item}
          dispatches={null}
          stale={disabled}
          reload={reload}
        />
      )}
      {error && <p role="alert">{error}</p>}
    </article>
  );
}

export function CoordinatorInbox({
  projectId,
  deliveries,
  stale,
  refreshDeliveries,
  wanted,
}: {
  projectId: string;
  deliveries: DeliveryView[];
  stale: boolean;
  refreshDeliveries: () => void;
  wanted: boolean;
}) {
  const [open, setOpen] = useState(wanted);
  const [asked, setAsked] = useState(wanted);
  if (asked !== wanted) {
    setAsked(wanted);
    if (wanted) setOpen(true);
  }
  const [status, setStatus] = useState<'open' | 'done' | 'superseded' | 'all'>('open');
  const [pages, setPages] = useState<number[]>([]);
  const before = pages.at(-1);
  const inbox = useProjectQuery<DeliveryInboxView>(
    'project.delivery_inbox',
    projectId,
    valid,
    { status, ...(before == null ? {} : { before: String(before) }) },
    { kinds: events },
  );
  const reload = () => {
    inbox.reload();
    refreshDeliveries();
  };
  const view = inbox.read;
  const locked = !view || inbox.stale || !!inbox.error;
  const filter = t({ id: 'project.coordinator.filter', defaultMessage: 'Decision status' });
  if (!open && !wanted && (!view || (!view.coordinator && !view.items.length))) return null;
  return (
    <details className="dl-experiment" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        {t({ id: 'project.coordinator.title', defaultMessage: 'Coordinator inbox' })}
      </summary>
      {open && (
        <div className="dl-section">
          <div>
            <button className="btn sm" type="button" onClick={reload}>
              {t({
                id: 'project.coordinator.refresh',
                defaultMessage: 'Refresh coordinator inbox',
              })}
            </button>
          </div>
          {inbox.error && <Failure error={inbox.error} onRetry={reload} />}
          {!view && !inbox.error && <Skeleton />}
          {view && (
            <>
              <CoordinatorProfile
                key={projectId}
                profile={view.coordinator}
                projectId={projectId}
                deliveries={deliveries}
                locked={locked}
                reload={inbox.reload}
              />
              {view.coordinator && (
                <>
                  <CoordinatorWake projectId={projectId} coordinator={view.coordinator} />
                  <Select
                    aria-label={filter}
                    value={status}
                    options={(['open', 'done', 'superseded', 'all'] as const).map((value) => ({
                      value,
                      label: statusText(value),
                    }))}
                    onChange={(s) => {
                      setStatus(s);
                      setPages([]);
                    }}
                  />
                  {!view.items.length && (
                    <p>
                      {t({
                        id: 'project.coordinator.empty',
                        defaultMessage: 'No decisions in this view.',
                      })}
                    </p>
                  )}
                  {view.items.map((item) => (
                    <CoordinatorDecision
                      key={item.id}
                      item={item}
                      view={deliveries.find((v) => v.delivery.id === item.delivery_id)}
                      locked={locked}
                      deliveryStale={stale}
                      reload={reload}
                    />
                  ))}
                  <div className="pj-rf-row">
                    {!!pages.length && (
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => setPages((p) => p.slice(0, -1))}
                      >
                        {t({ id: 'project.coordinator.newer', defaultMessage: 'Newer decisions' })}
                      </button>
                    )}
                    {view.has_more && view.next_cursor != null && (
                      <button
                        type="button"
                        className="btn sm"
                        disabled={locked}
                        onClick={() => setPages((p) => [...p, view.next_cursor!])}
                      >
                        {t({ id: 'project.coordinator.older', defaultMessage: 'Older decisions' })}
                      </button>
                    )}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      )}
    </details>
  );
}
