import { useEffect, useState, type ReactNode, type RefObject } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { X } from 'lucide-react';
import type { DeliveryDispatch } from '@pantheon/domain';
import type { DeliveryView } from '@pantheon/protocol';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { LoadError } from '../../components/LoadError';
import { Skeleton } from '../../components/PanelBoundary';
import { RuntimeGlyph, runtimeName } from '../../components/RuntimeGlyph';
import { useBoard } from '../../data/board';
import { DELIVERY_SELECTION_KEY, useShell } from '../../store';
import { runCommand } from '../../data/commands';
import { useReview } from '../../data/changes';
import { readStorage, writeStorage } from '../../data/local-storage';
import { failureText, reasonText } from '../../lib/daemon-text';
import { REPOSITORY_KINDS, useProjectQuery } from '../../data/project-read';
import { t } from '../../i18n';
import { copyText } from '../../lib/clipboard';
import { CreateDelivery } from './CreateDelivery';
import { DeliveryContract, versionLabel } from './DeliveryContract';
import { CoordinatorInbox } from './CoordinatorInbox';
import { ReviewExperiments } from './ReviewExperiments';
import { DeliveryDispatches } from './DeliveryDispatches';
import { DeliveryWatch } from './DeliveryWatch';
import { DeliveryWriterHandoff } from './DeliveryWriterHandoff';
import { DeliveryHistory } from './DeliveryHistory';
import { findingOpen } from '../sessions/inspector-model';
import { Flow, Place, Sha, Steps, deliverySteps, stageTone } from './delivery-visuals';
import { shortSha } from '../../data/format';

const events = new Set([
  ...REPOSITORY_KINDS,
  'delivery.created',
  'delivery.watch.armed',
  'delivery.watch.consumed',
  'delivery.watch.cancelled',
  'delivery.watch.expired',
  'delivery.watch.failed',
  'delivery.dispatch.queued',
  'delivery.dispatch.dispatched',
  'delivery.dispatch.acknowledged',
  'delivery.dispatch.completed',
  'delivery.dispatch.cancelled',
  'delivery.dispatch.failed',
  'delivery.dispatch.unknown',
  'delivery.contract.updated',
  'delivery.contract.accepted',
  'delivery.handoff.queued',
  'delivery.handoff.assigned',
  'delivery.handoff.sending',
  'delivery.handoff.delivered',
  'delivery.handoff.accepted',
  'delivery.handoff.declined',
  'delivery.handoff.unconfirmed',
  'delivery.handoff.recalled',
  'delivery.handoff.failed',
  'delivery.handoff.unknown',
  'review.requested',
  'review.completed',
  'review.failed',
  'review.reviewer_replaced',
  'review.verdict_recorded',
  'review.finding_resolved',
]);
const dispatchEvents = new Set([
  'delivery.dispatch.queued',
  'delivery.dispatch.dispatched',
  'delivery.dispatch.acknowledged',
  'delivery.dispatch.completed',
  'delivery.dispatch.cancelled',
  'delivery.dispatch.failed',
  'delivery.dispatch.unknown',
]);
export const deliveriesTitle = () =>
  t({ id: 'project.delivery.title', defaultMessage: 'Deliveries' });
const stageText = (stage: DeliveryView['stage']) =>
  t(
    {
      id: 'project.delivery.stage',
      defaultMessage:
        '{stage, select, writing {Waiting for commits} review {Ready for review} reviewing {Reviewing} fix {Changes requested} land {Ready to land} landing {Running gate and landing} blocked {Blocked} landed {Landed} other {Unavailable}}',
    },
    { stage },
  );
const reasonLabel = (reason: string) =>
  t(
    {
      id: 'project.delivery.reason',
      defaultMessage:
        '{reason, select, delivery_contract_changed {The contract changed. Review the current version.} delivery_contract_unaccepted {Read and accept this contract before starting review.} project_root_unavailable {Project folder unavailable. Restore the folder and refresh.} source_branch_unavailable {Restore the working branch and refresh.} target_branch_unavailable {Restore the target branch and refresh.} unrelated_history {The branches do not have a common ancestor.} git_unavailable {Git is unavailable for this repository.} detached_head {Check out the target branch in the project folder.} checkout_target {Check out the target branch in the project folder before landing.} no_gate_commands {Configure a project gate before landing.} no_committed_changes {Commit the work on the working branch.} no_changed_files {This commit has no file changes to review.} full_review_required {Request a review of the complete branch diff.} reviewing_previous_range {A review of an older commit is still running. Review the new range when it finishes.} new_commits_need_review {The working branch moved. Review the new commits.} review_failed {The reviewer failed. Inspect its receipt before retrying.} review_incomplete {The review is incomplete. Inspect its receipt before retrying.} review_changes_requested {The reviewer requested changes. See its receipt.} landing_already_running {Another landing is running.} landing_no_changes {No changes were landed.} head_in_target_without_landing {The target already contains this commit. No Pantheon landing receipt confirms how it got there.} other {{detail}}}',
    },
    { reason, detail: reasonText(reason) },
  );

export function DeliveryDetail({
  view,
  stale,
  reload,
}: {
  view: DeliveryView;
  stale: boolean;
  reload: () => void;
}) {
  const { delivery } = view;
  const version = delivery.contract?.version ?? 0;
  const focus = delivery.contract ? delivery.contract.focus : delivery.focus;
  const dispatches = useProjectQuery<DeliveryDispatch[]>(
    'project.delivery_dispatches',
    delivery.project_id,
    Array.isArray,
    undefined,
    { kinds: dispatchEvents },
  );
  const rows = dispatches.read?.filter((row) => row.delivery_id === delivery.id) ?? null;
  const activeDispatch = rows?.some(
    (row) => row.state === 'queued' || row.state === 'dispatched' || row.state === 'acknowledged',
  );
  useEffect(() => {
    if (!activeDispatch) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') dispatches.reload();
    }, 2500);
    return () => clearInterval(timer);
  }, [activeDispatch, dispatches.reload]);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<{ kind: 'review' | 'land'; id: string } | null>(null);
  const [confirm, setConfirm] = useState<{ head: string; target: string; version: number } | null>(
    null,
  );
  const [error, setError] = useState('');
  const [copied, setCopied] = useState<string | null>(null);
  const waiting =
    pending &&
    !(pending.kind === 'review' ? view.reviews : view.landings).some((a) => a.id === pending.id);
  const locked = busy || stale || !!waiting;
  async function act(action: 'review' | 'land') {
    if (locked) return;
    if (
      action === 'review' &&
      (!view.can_review || !view.base_sha || !view.head_sha || activeDispatch)
    )
      return;
    if (
      action === 'land' &&
      (!view.can_land ||
        !confirm ||
        confirm.head !== view.head_sha ||
        confirm.target !== view.target_sha ||
        confirm.version !== version)
    )
      return;
    setBusy(true);
    setError('');
    const result =
      action === 'review'
        ? await runCommand(
            'review.range',
            {
              root: delivery.root,
              base: 'refs/heads/' + delivery.target_branch,
              head: 'refs/heads/' + delivery.branch,
              expected_range: { from_sha: view.base_sha, to_sha: view.head_sha },
              runtimes: [delivery.reviewer],
              exclude_deleted: false,
              delivery_id: delivery.id,
              expected_contract_version: version,
            },
            null,
          )
        : await runCommand(
            'project.land',
            {
              root: delivery.root,
              branch: delivery.branch,
              delivery_id: delivery.id,
              expected_head: confirm!.head,
              expected_target: confirm!.target,
              expected_contract_version: confirm!.version,
            },
            null,
          );
    if (result.ok) {
      const receipt = result.value as { id?: string; review_id?: string };
      const id = action === 'review' ? receipt.review_id : receipt.id;
      if (id) setPending({ kind: action, id });
    } else setError(failureText(result.error));
    setConfirm(null);
    setBusy(false);
    reload();
  }
  const currentReview = view.reviews.find((review) => review.id === view.review_id);
  const receipt = useReview(view.stage === 'fix' ? view.review_id : null);
  const findings =
    receipt.data?.id === view.review_id && !receipt.stale && !receipt.error
      ? (receipt.data?.findings.filter(findingOpen) ?? [])
      : [];
  const blockedLanding =
    view.stage === 'blocked' && view.next_actor === delivery.writer
      ? view.landings.find(
          (a) =>
            a.state === 'blocked' &&
            a.head_sha === view.head_sha &&
            a.target_sha === view.target_sha,
        )
      : undefined;
  const handoff = [
    delivery.title,
    delivery.root,
    `${delivery.branch} ${view.head_sha ?? ''} → ${delivery.target_branch} ${view.target_sha ?? ''}`,
    delivery.contract && versionLabel(version),
    ...(delivery.contract?.criteria ?? []),
    focus,
    view.reason && reasonLabel(view.reason),
    currentReview &&
      `Review ${currentReview.id}: ${currentReview.base_sha ?? '—'}..${currentReview.head_sha ?? '—'}`,
    ...(currentReview?.verdicts ?? []).map((v) => `${v.runtime}: ${v.verdict} — ${v.summary}`),
    ...findings.slice(0, 8).map((f) => `${f.location} — ${f.impact}\n${f.evidence}`),
    blockedLanding &&
      `Landing ${blockedLanding.id}: ${blockedLanding.reason ?? blockedLanding.state}`,
    ...(blockedLanding?.gate_results ?? [])
      .filter(
        (g) => g.timed_out || g.state === 'failed' || (g.state !== 'skipped' && g.exit_code !== 0),
      )
      .map((g) => `${g.name} (exit ${g.exit_code ?? '—'}): ${g.output.slice(-1500)}`),
  ]
    .filter(Boolean)
    .join('\n');
  const finalSha =
    view.stage === 'landed'
      ? view.landings.find((attempt) => attempt.state === 'landed')?.to_sha
      : null;
  const destinationSha = finalSha ?? view.target_sha;
  const nextSessionId = view.next_actor === 'user' ? null : view.next_session_id;
  const sessionName = useBoard((s) => {
    if (!nextSessionId) return null;
    const session = s.board?.sessions?.find(
      (row) => row.id === nextSessionId && row.project_id === delivery.project_id,
    );
    return session?.title || session?.native_title || null;
  });
  const actor =
    view.next_actor === 'user'
      ? t({ id: 'project.delivery.you', defaultMessage: 'You' })
      : view.next_actor === 'pantheon'
        ? 'Pantheon'
        : view.next_actor && runtimeName(view.next_actor);
  return (
    <article aria-label={delivery.title} className="dl-detail">
      <header className="dl-head">
        <h3>{delivery.title}</h3>
        <span className="chip dv-state" data-state={stageTone(view.stage)}>
          {stageText(view.stage)}
        </span>
        {actor && (
          <span className="dl-next">
            {view.next_actor && view.next_actor !== 'user' && view.next_actor !== 'pantheon' && (
              <RuntimeGlyph runtime={view.next_actor} size={14} />
            )}
            {t({ id: 'project.delivery.next', defaultMessage: 'Next: {actor}' }, { actor })}
          </span>
        )}
        {nextSessionId && (
          <button
            type="button"
            className="btn sm"
            aria-label={t(
              {
                id: 'project.handoff.openNext',
                defaultMessage: 'Open next writer session {session}',
              },
              { session: sessionName ? sessionName + ' [' + nextSessionId + ']' : nextSessionId },
            )}
            title={nextSessionId}
            onClick={() =>
              useShell.getState().openProjectSession(delivery.project_id, nextSessionId)
            }
          >
            {sessionName ?? <code>{nextSessionId.slice(0, 8)}</code>}
          </button>
        )}
      </header>
      <div className="dl-route">
        <Sha refName={delivery.branch} sha={view.head_sha} />
        <Flow />
        <Sha refName={delivery.target_branch} sha={destinationSha} />
        <Place path={delivery.root} className="dl-root" />
      </div>
      <Steps
        label={t({ id: 'project.delivery.steps', defaultMessage: 'Delivery progress' })}
        steps={deliverySteps(view)}
      />
      {!delivery.contract && focus && <p>{focus}</p>}
      <DeliveryContract view={view} stale={stale} reload={reload} />
      {view.reason && (
        <p role="status" className="dl-reason" data-state={stageTone(view.stage)}>
          {reasonLabel(view.reason)}
        </p>
      )}
      {(view.stage === 'writing' ||
        view.stage === 'fix' ||
        (view.stage === 'blocked' && view.next_actor === delivery.writer)) && (
        <div>
          <p>
            {t(
              {
                id: 'project.delivery.native',
                defaultMessage:
                  'Continue in {writer} on {branch}, commit your changes and refresh.',
              },
              { writer: runtimeName(delivery.writer), branch: delivery.branch },
            )}
          </p>
          <button
            type="button"
            className="btn sm"
            onClick={async () => {
              const ok = await copyText(handoff);
              setCopied(ok ? handoff : null);
              if (!ok)
                setError(
                  t({
                    id: 'project.delivery.copyFailed',
                    defaultMessage: 'Could not copy the handoff.',
                  }),
                );
            }}
          >
            {copied === handoff
              ? t({ id: 'project.delivery.copied', defaultMessage: 'Handoff copied' })
              : t({ id: 'project.delivery.copy', defaultMessage: 'Copy writer handoff' })}
          </button>
        </div>
      )}
      <DeliveryWatch view={view} dispatches={rows} stale={stale} reload={reload} />
      <DeliveryWriterHandoff view={view} stale={stale} reload={reload} />
      {view.can_review && (view.stage === 'review' || view.stage === 'fix') && (
        <div className="pj-rf-row">
          <code>
            {view.base_sha && shortSha(view.base_sha)}…{view.head_sha && shortSha(view.head_sha)}
          </code>
          <button
            type="button"
            className={view.next_actor === delivery.reviewer ? 'btn pri' : 'btn'}
            disabled={locked || !!activeDispatch || !view.base_sha || !view.head_sha}
            onClick={() => void act('review')}
          >
            {t({ id: 'project.delivery.review', defaultMessage: 'Start external review' })}
          </button>
        </div>
      )}
      {view.can_land && (
        <button
          type="button"
          className={view.next_actor === delivery.writer ? 'btn' : 'btn pri'}
          disabled={locked || !view.head_sha || !view.target_sha}
          onClick={() => {
            if (view.head_sha && view.target_sha)
              setConfirm({ head: view.head_sha, target: view.target_sha, version });
          }}
        >
          {t({ id: 'project.delivery.land', defaultMessage: 'Run gate and land' })}
        </button>
      )}
      {waiting && (
        <p role="status">
          {t({
            id: 'project.delivery.waiting',
            defaultMessage: 'Request accepted. Waiting for the recorded attempt.',
          })}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {confirm && (
        <ConfirmDialog
          open
          title={t({ id: 'project.delivery.confirm', defaultMessage: 'Confirm landing' })}
          onOpenChange={(open) => {
            if (!open && !busy) setConfirm(null);
          }}
          cancelClassName="btn"
          cancelLabel={t({ id: 'project.delivery.cancel', defaultMessage: 'Cancel' })}
          confirmClassName="btn pri"
          confirmLabel={t({ id: 'project.delivery.confirm', defaultMessage: 'Confirm landing' })}
          disabled={
            locked ||
            !view.can_land ||
            confirm.head !== view.head_sha ||
            confirm.target !== view.target_sha ||
            confirm.version !== version
          }
          onConfirm={() => void act('land')}
        >
          <div className="dl-confirm">
            <p>
              <Place path={delivery.root} />
            </p>
            <p>{versionLabel(confirm.version)}</p>
            <p className="dl-route">
              <Sha refName={delivery.branch} sha={confirm.head} />
              <Flow />
              <Sha refName={delivery.target_branch} sha={confirm.target} />
            </p>
          </div>
        </ConfirmDialog>
      )}
      <DeliveryDispatches
        view={view}
        rows={rows}
        locked={locked || dispatches.stale}
        error={dispatches.error}
        retry={dispatches.reload}
        reload={() => {
          dispatches.reload();
          reload();
        }}
      />
      <DeliveryHistory view={view} />
    </article>
  );
}

export function Deliveries({
  projectId,
  initialId,
  wantInbox = false,
  wantExperiment = false,
}: {
  projectId: string;
  initialId?: string;
  wantInbox?: boolean;
  wantExperiment?: boolean;
}) {
  const history = useProjectQuery<DeliveryView[]>(
    'project.deliveries',
    projectId,
    Array.isArray,
    undefined,
    { kinds: events },
  );
  const key = DELIVERY_SELECTION_KEY + projectId;
  const [selected, setSelected] = useState(() => initialId ?? readStorage(key));
  const [creating, setCreating] = useState(false);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const matching = history.read?.find((v) => v.delivery.id === selected);
  const awaitingCreation = !!createdId && createdId === selected && !matching;
  const chosen = matching ?? history.read?.[0];
  const follow = history.read?.some(
    (v) =>
      v.stage === 'reviewing' ||
      v.stage === 'landing' ||
      v.handoffs?.some((h) => ['queued', 'assigned', 'sending', 'delivered'].includes(h.state)),
  )
    ? 2500
    : history.read?.some((v) => v.stage !== 'landed')
      ? 15000
      : 0;
  useEffect(() => {
    if (!follow) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') history.reload();
    }, follow);
    return () => clearInterval(timer);
  }, [follow, history.reload]);
  const select = (id: string) => {
    setSelected(id);
    writeStorage(key, id);
  };
  return (
    <section className="pj-card dl-panel" aria-label={deliveriesTitle()}>
      <div className="pj-ch">
        <h2 className="pj-h2">{deliveriesTitle()}</h2>
        <button type="button" className="btn sm" onClick={history.reload}>
          {t({ id: 'project.delivery.refresh', defaultMessage: 'Refresh deliveries' })}
        </button>
        {!creating && (
          <button
            type="button"
            className="btn sm pj-end"
            disabled={!history.read || !!history.error || history.stale}
            onClick={() => setCreating(true)}
          >
            {t({ id: 'project.delivery.new', defaultMessage: 'New delivery' })}
          </button>
        )}
        <Dialog.Close
          className={creating ? 'ib pj-end' : 'ib'}
          aria-label={t({ id: 'project.delivery.close', defaultMessage: 'Close deliveries' })}
        >
          <X className="ic-sm" aria-hidden="true" />
        </Dialog.Close>
      </div>
      {history.error && <LoadError message={history.error} onRetry={history.reload} />}
      {!history.read && !history.error && <Skeleton />}
      {creating && (
        <CreateDelivery
          projectId={projectId}
          created={(id) => {
            setCreatedId(id);
            select(id);
            setCreating(false);
            history.reload();
          }}
          cancel={() => setCreating(false)}
        />
      )}
      {!creating &&
        history.read &&
        (awaitingCreation ? (
          <Skeleton />
        ) : initialId && selected === initialId && !matching ? (
          <div>
            <p role="status">
              {t({
                id: 'project.watch.missing',
                defaultMessage: 'This delivery is unavailable in this project.',
              })}
            </p>
            {chosen && (
              <button type="button" className="btn sm" onClick={() => select(chosen.delivery.id)}>
                {t({ id: 'project.watch.browse', defaultMessage: 'Browse project deliveries' })}
              </button>
            )}
          </div>
        ) : chosen ? (
          <>
            {history.read.length > 1 && (
              <nav
                className="dl-list"
                aria-label={t({
                  id: 'project.delivery.list',
                  defaultMessage: 'Project deliveries',
                })}
              >
                {history.read.map((v) => (
                  <button
                    key={v.delivery.id}
                    type="button"
                    className="chip dv-state dl-pick"
                    data-state={stageTone(v.stage)}
                    aria-current={v.delivery.id === chosen.delivery.id ? 'true' : undefined}
                    title={stageText(v.stage)}
                    onClick={() => select(v.delivery.id)}
                  >
                    {v.delivery.title}
                  </button>
                ))}
              </nav>
            )}
            <DeliveryDetail
              key={chosen.delivery.id}
              view={chosen}
              stale={!!history.error || history.stale}
              reload={history.reload}
            />
          </>
        ) : (
          <p>
            {t({
              id: 'project.delivery.empty',
              defaultMessage:
                'No deliveries yet. Track a working branch from its first review through landing.',
            })}
          </p>
        ))}
      <CoordinatorInbox
        key={'inbox/' + projectId}
        projectId={projectId}
        deliveries={history.read ?? []}
        stale={history.stale || !!history.error}
        refreshDeliveries={history.reload}
        wanted={wantInbox}
      />
      <ReviewExperiments key={projectId} projectId={projectId} wanted={wantExperiment} />
    </section>
  );
}

export function DeliveriesDrawer({
  open,
  onOpenChange,
  container,
  finalFocus,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  container: RefObject<HTMLElement | null>;
  finalFocus: RefObject<HTMLElement | null>;
  children?: ReactNode;
}) {
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => onOpenChange(next)}
      modal={false}
      disablePointerDismissal
    >
      <Dialog.Portal container={container}>
        <Dialog.Popup className="dl-drawer" aria-label={deliveriesTitle()} finalFocus={finalFocus}>
          {children}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
