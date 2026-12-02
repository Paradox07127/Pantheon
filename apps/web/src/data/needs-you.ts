import { useCallback, useEffect, useRef, useState } from 'react';
import type { NeedsYouItem } from '@pantheon/domain';
import type { BridgeResult, DesktopBridge } from '@pantheon/protocol';
import { t } from '../i18n';
import { reasonText } from '../lib/daemon-text';
import { MINUTE } from '../lib/time-text';
import { useBoard } from './board';
import type { DaemonEvent } from './sync';
import { ipcFailed, NO_BRIDGE } from './workbench-sessions';

export interface Availability {
  enabled: boolean;
  reason: string | null;
}

export interface NeedsYouState {
  items: NeedsYouItem[] | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

export function touchesNeedsYou(kind: string): boolean {
  return (
    kind.startsWith('approval.') ||
    kind.startsWith('delivery.') ||
    kind === 'review.completed' ||
    kind === 'review.failed' ||
    kind === 'review.finding_resolved' ||
    kind === 'review.verdict_recorded' ||
    [
      'session.reconciling',
      'session.resume_failed',
      'session.resumed',
      'session.recovered',
      'session.closed',
      'workspace.provisioning',
      'workspace.repository_changed',
      'project.gate_set',
      'project.baseline_failed',
      'project.removed',
      'project.restored',
      'session.gate_started',
      'session.gate_checked',
      'session.gate_run_failed',
      'session.gate_run_cancel_requested',
      'session.gate_run_cancelled',
      'session.gate_run_completed',
      'session.merge_blocked',
      'session.merge_started',
      'session.merge_cancel_requested',
      'session.merge_cancelled',
      'session.merge_stuck',
      'session.discard_failed',
      'session.merged',
      'session.discarded',
      'session.archived',
      'session.unarchived',
      'session.deleted',
      'turn.queued',
      'turn.running',
      'turn.completed',
      'turn.failed',
      'turn.cancelled',
      'session.turn_stalled',
      'workflow.policy_changed',
      'setting.proposed',
      'setting.proposal_decided',
    ].includes(kind)
  );
}

export function needsYouTrigger(events: readonly DaemonEvent[]): number {
  for (let i = events.length - 1; i >= 0; i--)
    if (touchesNeedsYou(events[i]!.kind)) return events[i]!.sequence;
  return 0;
}

export const needRowKey = (item: Pick<NeedsYouItem, 'source' | 'reason' | 'request_id'>): string =>
  `${item.source.table}:${item.source.id}:${item.reason}:${item.request_id ?? ''}`;

export function deliveryAttentionText(item: NeedsYouItem) {
  return t(
    {
      id: 'project.watch.attentionReason',
      defaultMessage:
        '{reason, select, watch_blocked {Commit watch stopped. Check its receipt.} delivery_unknown {Delivery to the runtime needs verification.} review_failed {Review failed. Inspect the receipt.} gate_failed {Landing gate failed. Inspect the check results.} writer_declined {The writer declined the handoff.} writer_unconfirmed {The writer did not explicitly accept or decline.} landing_blocked {Landing is blocked. Inspect its receipt.} ready_to_land {Review passed. Check the landing requirements.} landed {Delivery landed.} other {Delivery needs attention.}}',
    },
    { reason: item.delivery_attention ?? 'other' },
  );
}

async function readNeedsYou(
  bridge: Pick<DesktopBridge, 'query'>,
  project_id: string | null,
): Promise<BridgeResult<NeedsYouItem[]>> {
  const result = await bridge
    .query('needs_you.list', project_id ? { project_id } : undefined)
    .catch(ipcFailed);
  if (!result.ok) return result;
  const items = (result.value as { items?: unknown } | null)?.items;
  if (!Array.isArray(items))
    return { ok: false, error: { code: 'bad_response', message: 'items is not a list' } };
  return { ok: true, value: items as NeedsYouItem[] };
}

const reloads = new Set<(project: string) => void>();
export function reloadDeliveryAttention(project: string) {
  for (const refresh of reloads) refresh(project);
}
export function useNeedsYou(project_id: string | null): NeedsYouState {
  const trigger = useBoard((s) => needsYouTrigger(s.events));
  const live = useBoard((s) => s.status.state === 'live');
  const resync = useBoard((s) => s.resync);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const refresh = (project: string) => {
      if (project_id === null || project_id === project) setAttempt((n) => n + 1);
    };
    reloads.add(refresh);
    return () => {
      reloads.delete(refresh);
    };
  }, [project_id]);
  const [state, setState] = useState<Omit<NeedsYouState, 'reload'> & { of: string | null }>({
    items: null,
    loading: true,
    error: null,
    of: project_id,
  });
  const wanted = useRef(project_id);
  wanted.current = project_id;
  const runs = useRef({ started: 0, taken: 0 });
  const reconnects = useRef({ live, count: 0 });
  if (reconnects.current.live !== live)
    reconnects.current = { live, count: reconnects.current.count + (live ? 1 : 0) };
  const reconnected = reconnects.current.count;
  const [clock, setClock] = useState(0);
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setClock((n) => n + 1), MINUTE);
    return () => clearInterval(timer);
  }, [live]);

  useEffect(() => {
    const bridge = window.pantheon;
    const run = ++runs.current.started;
    setState((s) => (s.items !== null && s.of === project_id ? s : { ...s, loading: true }));
    void (
      bridge
        ? readNeedsYou(bridge, project_id)
        : Promise.resolve<BridgeResult<NeedsYouItem[]>>({ ok: false, error: NO_BRIDGE })
    ).then((result) => {
      if (wanted.current !== project_id || run < runs.current.taken) return;
      runs.current.taken = run;
      const newer = run !== runs.current.started;
      setState((s) => {
        const items = s.of === project_id ? s.items : null;
        return result.ok
          ? { items: result.value, loading: false, error: null, of: project_id }
          : {
              items,
              loading: newer && items === null,
              error: t(
                { id: 'data.failure.reasonMessage', defaultMessage: '{reason} ({message})' },
                { reason: reasonText(result.error.code), message: result.error.message },
              ),
              of: project_id,
            };
      });
    });
  }, [project_id, trigger, reconnected, resync, attempt, clock]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  const { of, ...shown } = state;
  return of === project_id
    ? { ...shown, reload }
    : { items: null, loading: true, error: null, reload };
}
