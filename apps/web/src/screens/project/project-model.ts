import type {
  PlanItemView,
  ProjectOverlap,
  ProjectPlanView,
  ProjectSummary,
  WorkbenchSession,
} from '@pantheon/protocol';
import type { GlyphName } from '../../components/SessionStateIcon';
import { changeSessionId } from '../../data/changes';
import { t } from '../../i18n';
import { listText } from '../../lib/list-text';
import { rejectionText, STATUS_GLYPH } from '../changes/ChangesScreen';
import { sessionRow } from '../sessions/model';
import { TURN_HOLDING_STATES } from '../sessions/session-groups';
import { spawnedOf } from '../sessions/RunMap';

const CLOSED: readonly WorkbenchSession['state'][] = ['failed', 'merged', 'discarded', 'done'];

export function mainAgent(
  sessions: readonly WorkbenchSession[] | null,
  residentId: string | null = null,
): WorkbenchSession | null {
  let best: WorkbenchSession | null = null;
  for (const s of sessions ?? []) {
    if (!s.conductor || CLOSED.includes(s.state)) continue;
    if (s.id === residentId) return s;
    if (s.archived_at) continue;
    if (!best || Date.parse(s.last_activity_at) > Date.parse(best.last_activity_at)) best = s;
  }
  return best;
}

export const agentRows = (
  main: WorkbenchSession,
  sessions: readonly WorkbenchSession[] | null,
): readonly WorkbenchSession[] => [main, ...spawnedOf(main, sessions)];

export const takingTurns = (sessions: readonly WorkbenchSession[]): number =>
  sessions.filter(
    (s) =>
      TURN_HOLDING_STATES.has(s.state) ||
      s.last_turn?.state === 'queued' ||
      s.last_turn?.state === 'running',
  ).length;

interface StatusCount {
  key: 'running' | 'waiting' | 'ready' | 'failed' | 'today';
  label: string;
  count: number | null;
  longest?: number;
}

export function statusCounts(summary: ProjectSummary | undefined): StatusCount[] {
  const counts = summary?.counts;
  return [
    {
      key: 'running',
      label: t({ id: 'project.status.running', defaultMessage: 'Running' }),
      count: counts?.running ?? null,
    },
    {
      key: 'waiting',
      label: t({ id: 'project.status.waiting', defaultMessage: 'Waiting for you' }),
      count: summary ? summary.needs_you : null,
      ...(summary?.waiting ? { longest: summary.waiting.longest_wait_ms } : {}),
    },
    {
      key: 'ready',
      label: t({ id: 'project.status.ready', defaultMessage: 'Can land' }),
      count: counts?.ready ?? null,
    },
    {
      key: 'failed',
      label: t({ id: 'project.status.failed', defaultMessage: 'Failed' }),
      count: counts?.failed ?? null,
    },
    {
      key: 'today',
      label: t({ id: 'project.status.landedToday', defaultMessage: 'Landed today' }),
      count: summary ? summary.merged_today : null,
    },
  ];
}

type Plan = NonNullable<ProjectPlanView['plan']>;

export type ShownPlanItem = PlanItemView & { stage: Exclude<PlanItemView['stage'], 'dropped'> };

export interface PlanGroup {
  id: string | null;
  title: string;
  items: ShownPlanItem[];
}

export function planGroups(plan: Plan, keep?: ReadonlySet<string>): PlanGroup[] {
  const shown = plan.items.flatMap((item): ShownPlanItem[] =>
    !item.dropped
      ? [item as ShownPlanItem]
      : keep?.has(item.id)
        ? [{ ...item, stage: 'plan' }]
        : [],
  );
  const known = new Set(plan.milestones.map((m) => m.id));
  return [
    ...plan.milestones.map((m) => ({
      id: m.id,
      title: m.title,
      items: shown.filter((item) => item.milestone === m.id),
    })),
    {
      id: null,
      title: t({ id: 'project.plan.other', defaultMessage: 'Other' }),
      items: shown.filter((item) => !item.milestone || !known.has(item.milestone)),
    },
  ].filter((group) => group.items.length > 0);
}

export type PlanBucket = 'landed' | 'active' | 'needs_you' | 'failed' | 'not_started' | 'abandoned';

const BUCKETS: readonly PlanBucket[] = [
  'landed',
  'active',
  'needs_you',
  'failed',
  'not_started',
  'abandoned',
];

const BUCKET_TEXT: Record<PlanBucket, (count: number) => string> = {
  landed: (count) =>
    t({ id: 'project.plan.count.landed', defaultMessage: '{count} landed' }, { count }),
  active: (count) =>
    t({ id: 'project.plan.count.active', defaultMessage: '{count} in progress' }, { count }),
  needs_you: (count) =>
    t({ id: 'project.plan.count.needsYou', defaultMessage: '{count} waiting for you' }, { count }),
  failed: (count) =>
    t({ id: 'project.plan.count.failed', defaultMessage: '{count} failed' }, { count }),
  not_started: (count) =>
    t({ id: 'project.plan.count.notStarted', defaultMessage: '{count} not started' }, { count }),
  abandoned: (count) =>
    t({ id: 'project.plan.count.abandoned', defaultMessage: '{count} abandoned' }, { count }),
};

export function planBucket(item: ShownPlanItem): PlanBucket {
  if (item.stage === 'landed') return 'landed';
  if (
    item.status === 'needs_you' ||
    item.status === 'failed' ||
    item.status === 'not_started' ||
    item.status === 'abandoned'
  )
    return item.status;
  return 'active';
}

interface MilestoneCount {
  landed: number;
  total: number;
  parts: { bucket: PlanBucket; count: number }[];
  label: string;
}

export function milestoneCount(items: readonly ShownPlanItem[]): MilestoneCount {
  const parts = BUCKETS.map((bucket) => ({
    bucket,
    count: items.filter((item) => planBucket(item) === bucket).length,
  })).filter((part) => part.count > 0);
  return {
    landed: items.filter((item) => item.stage === 'landed').length,
    total: items.length,
    parts,
    label: t(
      {
        id: 'project.plan.milestoneLabel',
        defaultMessage: '{count, plural, one {# item} other {# items}}: {parts}',
      },
      {
        count: items.length,
        parts: listText(...parts.map((part) => BUCKET_TEXT[part.bucket](part.count))),
      },
    ),
  };
}

export type PlanReason =
  | { kind: 'failure'; text: string; handledBy: 'main_agent' | 'you'; stuckSince?: string }
  | { kind: 'review_rejected'; text: string }
  | { kind: 'stuck'; stuckSince: string }
  | { kind: 'needs_you'; text: string; sessionId: string }
  | { kind: 'waiting'; text: string };

export const forYouText = (): string =>
  t({ id: 'project.plan.forYou', defaultMessage: 'Up to you' });

export function planGlyph(item: ShownPlanItem): GlyphName {
  if (item.stage === 'landed') return 'merged';
  if (item.stage === 'abandoned') return 'discarded';
  if (item.change) return STATUS_GLYPH[item.change.status];
  return item.status === 'running' ? 'running' : 'idle';
}

export function planReason(
  item: ShownPlanItem,
  items: readonly PlanItemView[],
  sessions: readonly WorkbenchSession[] | null,
): PlanReason | null {
  if (item.failure)
    return {
      kind: 'failure',
      text: item.failure.reason,
      handledBy: item.failure.handled_by,
      ...(item.stuck_since ? { stuckSince: item.stuck_since } : {}),
    };
  const rejection = item.change?.review?.rejection;
  if (item.stage === 'review' && rejection)
    return {
      kind: 'review_rejected',
      text: `${rejectionText(rejection.runtime)} · ${rejection.summary}`,
    };
  if (item.stuck_since) return { kind: 'stuck', stuckSince: item.stuck_since };
  const sessionId = item.change ? changeSessionId(item.change) : null;
  if (item.status === 'needs_you' && sessionId) {
    const asks = sessions?.find((s) => s.id === sessionId)?.recap?.needs_you;
    return { kind: 'needs_you', text: asks || forYouText(), sessionId };
  }
  if (item.status !== 'not_started') return null;
  const upstream = (item.depends_on ?? [])
    .map((id) => items.find((other) => other.id === id))
    .filter((other): other is PlanItemView => !!other && other.stage !== 'landed');
  if (upstream.length === 0) return null;
  return {
    kind: 'waiting',
    text: t(
      { id: 'project.plan.waitingOn', defaultMessage: 'Waiting for {titles} to land' },
      {
        titles: upstream
          .map((other) => other.title)
          .join(t({ id: 'project.plan.titleJoin', defaultMessage: ', ' })),
      },
    ),
  };
}

const STAGE_CELLS = ['plan', 'write', 'checks', 'review', 'merge'] as const;

const STAGE_NAME: Record<ShownPlanItem['stage'], () => string> = {
  plan: () => t({ id: 'project.plan.stage.plan', defaultMessage: 'Plan' }),
  write: () => t({ id: 'project.plan.stage.write', defaultMessage: 'Write' }),
  checks: () => t({ id: 'project.plan.stage.checks', defaultMessage: 'Checks' }),
  review: () => t({ id: 'project.plan.stage.review', defaultMessage: 'Review' }),
  merge: () => t({ id: 'project.plan.stage.merge', defaultMessage: 'Merge' }),
  landed: () => t({ id: 'project.plan.stage.landed', defaultMessage: 'Landed' }),
  abandoned: () => t({ id: 'project.plan.stage.abandoned', defaultMessage: 'Abandoned' }),
};

type StageCell = 'done' | 'current' | 'empty';

interface PlanStage {
  name: string;
  label: string;
  cells: StageCell[];
}

export function planStage(item: ShownPlanItem): PlanStage {
  const name =
    item.stage === 'plan'
      ? t({ id: 'project.plan.stage.notStarted', defaultMessage: 'Not started' })
      : STAGE_NAME[item.stage]();
  const idle = item.stage === 'plan' || item.stage === 'abandoned';
  const at =
    item.stage === 'landed'
      ? STAGE_CELLS.length
      : (STAGE_CELLS as readonly string[]).indexOf(item.stage);
  return {
    name,
    label: t({ id: 'project.plan.stageLabel', defaultMessage: 'Stage: {stage}' }, { stage: name }),
    cells: STAGE_CELLS.map((_, k) => (idle || k > at ? 'empty' : k < at ? 'done' : 'current')),
  };
}

const GATE_RUN_TEXT: Record<PlanItemView['gate_runs'][number], () => string> = {
  passed: () => t({ id: 'project.plan.gate.passed', defaultMessage: 'passed' }),
  failed: () => t({ id: 'project.plan.gate.failed', defaultMessage: 'failed' }),
  skipped: () => t({ id: 'project.plan.gate.skipped', defaultMessage: 'skipped' }),
};

export const gateRunsLabel = (runs: PlanItemView['gate_runs']): string =>
  t(
    {
      id: 'project.plan.gateLabel',
      defaultMessage: '{count, plural, one {Gate ran once} other {Gate ran # times}}: {results}',
    },
    { count: runs.length, results: listText(...runs.map((run) => GATE_RUN_TEXT[run]())) },
  );

export interface Upstream {
  id: string;
  title: string;
  landed: boolean;
}

export const upstreamOf = (item: PlanItemView, items: readonly PlanItemView[]): Upstream[] =>
  (item.depends_on ?? []).flatMap((id) => {
    const other = items.find((each) => each.id === id);
    return other ? [{ id, title: other.title, landed: other.stage === 'landed' }] : [];
  });

export const dependencyLabel = (ups: readonly Upstream[]): string =>
  t(
    {
      id: 'project.inspector.deps.label',
      defaultMessage: 'Depends on: {upstream}, then this item',
    },
    {
      upstream: listText(
        ...ups.map((up) =>
          up.landed
            ? t(
                { id: 'project.inspector.deps.landed', defaultMessage: '{title} landed' },
                { title: up.title },
              )
            : t(
                { id: 'project.inspector.deps.notLanded', defaultMessage: '{title} not landed' },
                { title: up.title },
              ),
        ),
      ),
    },
  );

interface Overlap {
  sessionId: string;
  paths: readonly string[];
}

export const overlapsOf = (
  overlap: ProjectOverlap | null | undefined,
  sessionId: string | null | undefined,
): Overlap[] =>
  (sessionId &&
    overlap?.pairs.flatMap(({ session_ids: [a, b], paths }) =>
      a === sessionId
        ? [{ sessionId: b, paths }]
        : b === sessionId
          ? [{ sessionId: a, paths }]
          : [],
    )) ||
  [];

export function overlapText(
  others: readonly Overlap[],
  sessions: readonly WorkbenchSession[] | null,
): string | null {
  if (others.length === 0) return null;
  const other = others.length === 1 && sessions?.find((s) => s.id === others[0]!.sessionId);
  return other
    ? t(
        { id: 'project.overlap.one', defaultMessage: 'Changed the same file as “{title}”' },
        { title: sessionRow(other).title },
      )
    : t(
        {
          id: 'project.overlap.many',
          defaultMessage:
            '{count, plural, one {Changed the same file as # session} other {Changed the same file as # sessions}}',
        },
        { count: others.length },
      );
}

export const SHOWN_PATHS = 5;

interface AcceptAction {
  accepted: boolean;
  label: string;
  blocked: string | null;
}

export function acceptAction(item: PlanItemView): AcceptAction {
  if (item.accepted)
    return {
      accepted: false,
      label: t({ id: 'project.inspector.unaccept', defaultMessage: 'Take back acceptance' }),
      blocked: null,
    };
  return {
    accepted: true,
    label: t({ id: 'project.inspector.accept', defaultMessage: 'Accept' }),
    blocked: item.failure
      ? t({
          id: 'project.inspector.acceptBlocked',
          defaultMessage: 'The failure is not resolved yet, so it cannot be accepted',
        })
      : null,
  };
}
