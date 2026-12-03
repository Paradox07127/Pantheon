import {
  id,
  requireThat,
  type Event,
  type MilestoneCheckRun,
  type NeedsYouItem,
  type PlanItem,
  type PlanMilestone,
  type Project,
  type ProjectPlan,
  type Workspace,
} from '@pantheon/domain';
import type { MilestoneState, PlanItemStatus, PlanRevision } from '@pantheon/protocol';
import { userOnly, type ControlContext } from './context.js';
import { action, type NeedsYouScope } from './needs-you-item.js';

const TABLE = 'project_plans';

const iso = (at: number) => new Date(at).toISOString();

type PlanRows = Pick<ProjectPlan, 'milestones' | 'items'>;
type CheckOutcome = Pick<MilestoneCheckRun, 'commit' | 'results' | 'failed' | 'error'>;
export interface MilestoneCheckJob {
  project_id: string;
  milestone_id: string;
  run_id: string;
  source: string;
  branch: string;
}

export function mergeOf(item: PlanItem, sessionId: string, merges: Event[]) {
  const namedAt = Date.parse(item.named_at?.[sessionId] ?? '') || 0;
  return merges.findLast(
    (event) => event.aggregate_id === sessionId && event.created_at >= namedAt,
  );
}

const landed = (item: PlanItem, merges: Event[]) =>
  (item.session_ids ?? []).some((each) => mergeOf(item, each, merges));

const satisfied = (plan: PlanRows, milestone: PlanMilestone, merges: Event[]) =>
  plan.items.every(
    (item) => item.milestone !== milestone.id || item.dropped || landed(item, merges),
  );

export const enabledChecks = (milestone: PlanMilestone) =>
  (milestone.checks ?? []).filter((command) => command.enabled !== false);

function lastMerge(plan: PlanRows, milestone: PlanMilestone, merges: Event[]) {
  return plan.items
    .filter((item) => item.milestone === milestone.id && !item.dropped)
    .flatMap((item) => (item.session_ids ?? []).map((each) => mergeOf(item, each, merges)))
    .reduce<Event | undefined>(
      (last, each) => (each && (!last || each.sequence > last.sequence) ? each : last),
      undefined,
    );
}

function currentRun(plan: PlanRows, milestone: PlanMilestone, merges: Event[]) {
  const run = milestone.check_run,
    merged = lastMerge(plan, milestone, merges);
  return run && (!merged || Date.parse(run.started_at) >= merged.created_at) ? run : undefined;
}

export const checkFailure = (run: MilestoneCheckRun) => run.error ?? run.failed;

function checkState(plan: PlanRows, milestone: PlanMilestone, merges: Event[]) {
  if (!enabledChecks(milestone).length) return 'passed';
  const run = currentRun(plan, milestone, merges);
  if (!run?.finished_at) return 'checking';
  return checkFailure(run) === undefined ? 'passed' : 'check_failed';
}

export function milestoneCheck(milestone: PlanMilestone) {
  const failed = milestone.check_run?.failed;
  return {
    passed: (milestone.check_run?.results.length ?? 0) - (failed === undefined ? 0 : 1),
    total: enabledChecks(milestone).length,
    ...(failed === undefined ? {} : { failed }),
  };
}

export function milestoneStates(plan: PlanRows, merges: Event[]) {
  let blocker: PlanMilestone | undefined;
  return plan.milestones.map((milestone) => {
    const check = checkState(plan, milestone, merges);
    const state: MilestoneState = milestone.done
      ? 'done'
      : blocker
        ? 'locked'
        : !satisfied(plan, milestone, merges)
          ? 'open'
          : check !== 'passed'
            ? check
            : milestone.require_user_accept
              ? 'waiting_you'
              : 'open';
    if (!milestone.done) blocker ??= milestone;
    return { milestone, state };
  });
}

export function closeMilestones(plan: PlanRows, merges: Event[], at: string): PlanMilestone[] {
  let reached = true;
  return plan.milestones.map((milestone) => {
    if (milestone.done || !reached) return milestone;
    if (
      !milestone.require_user_accept &&
      satisfied(plan, milestone, merges) &&
      checkState(plan, milestone, merges) === 'passed'
    )
      return { ...milestone, done: { at, by: 'auto' } };
    reached = false;
    return milestone;
  });
}

export function finishCheck(
  ctx: ControlContext,
  projectId: string,
  milestoneId: string,
  outcome: CheckOutcome,
  causation: string,
) {
  const before = ctx.store.must<ProjectPlan>(TABLE, projectId);
  const finished_at = iso(ctx.store.now());
  const milestones = before.milestones.map((each) =>
    each.id === milestoneId
      ? { ...each, check_run: { ...each.check_run!, ...outcome, finished_at } }
      : each,
  );
  const merges = ctx.store.kindEvents(projectId, ['session.merged']);
  const plan = writeMilestones(ctx, before, milestones, merges, 'pantheon', causation);
  return plan.milestones.find((each) => each.id === milestoneId)!;
}

const dueCheck = (plan: PlanRows, merges: Event[]) =>
  milestoneStates(plan, merges).find(
    ({ milestone, state }) => state === 'checking' && !currentRun(plan, milestone, merges),
  )?.milestone;

export function withDueCheck(
  ctx: ControlContext,
  projectId: string,
  plan: PlanRows,
  merges: Event[],
): PlanMilestone[] {
  const due = dueCheck(plan, merges);
  if (!due) return plan.milestones;
  const landed = lastMerge(plan, due, merges)?.payload as
    { source?: string; branch?: string } | undefined;
  const run: MilestoneCheckRun = {
    id: id(),
    started_at: iso(ctx.store.now()),
    results: [],
  };
  const job: MilestoneCheckJob = {
    project_id: projectId,
    milestone_id: due.id,
    run_id: run.id,
    source: landed?.source ?? ctx.store.must<Project>('projects', projectId).roots[0]!,
    branch: landed?.branch ?? 'HEAD',
  };
  ctx.store.enqueue('milestone.check', job);
  return plan.milestones.map((each) => (each === due ? { ...each, check_run: run } : each));
}

export function recoverMilestoneChecks(ctx: ControlContext): void {
  for (const plan of ctx.store.list<ProjectPlan>(TABLE))
    for (const milestone of plan.milestones)
      if (milestone.check_run && milestone.check_run.finished_at === undefined) {
        const runId = milestone.check_run.id;
        if (ctx.store.get<Workspace>('workspaces', runId))
          ctx.store.enqueue('workspace.remove', { workspace_id: runId, reason: 'milestone_check' });
        finishCheck(
          ctx,
          plan.project_id,
          milestone.id,
          { results: milestone.check_run.results, error: 'daemon_restart' },
          runId,
        );
      }
}

function blockerOf(plan: Pick<ProjectPlan, 'milestones'>, item: PlanItem) {
  const index = plan.milestones.findIndex((each) => each.id === item.milestone);
  return index < 0 ? undefined : plan.milestones.slice(0, index).find((each) => !each.done);
}

export function milestoneAcceptItems(ctx: ControlContext, scope: NeedsYouScope): NeedsYouItem[] {
  const { principal, listedProject } = scope;
  return ctx.store
    .list<ProjectPlan>(TABLE)
    .filter((plan) => listedProject(plan.project_id))
    .flatMap((plan) => {
      const waiting = milestoneStates(
        plan,
        ctx.store.kindEvents(plan.project_id, ['session.merged']),
      ).find((each) => each.state === 'waiting_you')?.milestone;
      if (!waiting) return [];
      const accept = action('project.plan.milestone.accept', () => userOnly(principal));
      return [
        {
          source: { table: 'project_plans', id: plan.id, revision: plan.revision },
          kind: 'milestone_accept',
          project_id: plan.project_id,
          status: 'waiting',
          created_at: Date.parse(plan.updated_at),
          reason: 'milestone_accept',
          decision: 'other',
          primary: 'project.plan.milestone.accept',
          actions: [accept],
          milestone: { id: waiting.id, title: waiting.title },
        },
      ];
    });
}

const writtenStatus = (item: PlanItem): PlanItemStatus =>
  item.dropped ? 'dropped' : item.accepted ? 'accepted' : 'open';

export function recordPlan(
  ctx: ControlContext,
  before: ProjectPlan | undefined,
  plan: ProjectPlan,
  author: string,
) {
  const previous = new Map(before?.items.map((item) => [item.id, item]));
  const changes: PlanRevision['changes'] = {
    added: [],
    removed: [],
    status_changed: [],
    moved: [],
  };
  for (const item of plan.items) {
    const old = previous.get(item.id);
    if (!old) {
      changes.added.push(item.id);
      continue;
    }
    previous.delete(item.id);
    const from = writtenStatus(old),
      to = writtenStatus(item);
    if (from !== to) changes.status_changed.push({ id: item.id, from, to });
    if (old.milestone !== item.milestone)
      changes.moved.push({ id: item.id, from: old.milestone ?? null, to: item.milestone ?? null });
  }
  changes.removed = [...previous.keys()];
  const { revision, updated_at, milestones, items } = plan;
  const snapshot: PlanRevision = {
    revision,
    updated_at,
    author,
    milestones,
    items,
    changes,
    replan: changes.removed.length > 0 || changes.moved.length > 0,
  };
  ctx.store
    .statement('INSERT INTO project_plan_revisions(project_id, revision, data) VALUES(?,?,?)')
    .run(plan.project_id, revision, JSON.stringify(snapshot));
}

export function requireUnlocked(plan: Pick<ProjectPlan, 'milestones'>, item: PlanItem) {
  const blocker = blockerOf(plan, item);
  requireThat(
    !blocker,
    'invalid_state',
    `Item ${item.id} is in a locked milestone; it opens once milestone "${blocker?.title}" is done`,
  );
}

export function recordDone(
  ctx: ControlContext,
  before: PlanMilestone[],
  plan: ProjectPlan,
  causation: string,
) {
  for (const milestone of plan.milestones)
    if (milestone.done && !before.find((each) => each.id === milestone.id)?.done)
      ctx.store.event(
        'project.milestone_done',
        plan,
        plan.project_id,
        { milestone_id: milestone.id, by: milestone.done.by },
        causation,
      );
}

export function writeMilestones(
  ctx: ControlContext,
  before: ProjectPlan,
  milestones: PlanMilestone[],
  merges: Event[],
  author: string,
  causation: string,
) {
  const updated_at = iso(ctx.store.now());
  const closed = {
    milestones: closeMilestones({ milestones, items: before.items }, merges, updated_at),
    items: before.items,
  };
  const plan = ctx.store.update(
    TABLE,
    { ...before, milestones: withDueCheck(ctx, before.project_id, closed, merges), updated_at },
    before.revision,
  );
  recordPlan(ctx, before, plan, author);
  recordDone(ctx, before.milestones, plan, causation);
  return plan;
}

export function settleMilestones(ctx: ControlContext, projectId: string, causation = '') {
  const before = ctx.store.get<ProjectPlan>(TABLE, projectId);
  if (!before) return;
  const merges = ctx.store.kindEvents(projectId, ['session.merged']);
  const closed = {
    milestones: closeMilestones(before, merges, iso(ctx.store.now())),
    items: before.items,
  };
  if (
    closed.milestones.some((each, index) => each !== before.milestones[index]) ||
    dueCheck(closed, merges)
  )
    writeMilestones(ctx, before, before.milestones, merges, 'pantheon', causation);
}

export function requirePlanItemOpen(ctx: ControlContext, projectId: string, itemId: string) {
  const plan = ctx.store.get<ProjectPlan>(TABLE, projectId);
  const item = plan?.items.find((each) => each.id === itemId);
  requireThat(
    plan && item && !item.dropped,
    'invalid_input',
    `The plan has no item ${itemId} that is not dropped`,
  );
  requireUnlocked(plan, item);
  return plan;
}

export function addPlanItemSessions(
  ctx: ControlContext,
  projectId: string,
  itemId: string,
  sessionIds: string[],
  author: string,
  causation: string,
) {
  const before = requirePlanItemOpen(ctx, projectId, itemId);
  const updated_at = iso(ctx.store.now());
  const items = before.items.map((item) =>
    item.id !== itemId
      ? item
      : {
          ...item,
          session_ids: [...(item.session_ids ?? []), ...sessionIds],
          named_at: {
            ...item.named_at,
            ...Object.fromEntries(sessionIds.map((each) => [each, updated_at])),
          },
        },
  );
  const plan = ctx.store.update(TABLE, { ...before, items, updated_at }, before.revision);
  recordPlan(ctx, before, plan, author);
  ctx.store.event(
    'project.plan_updated',
    plan,
    projectId,
    { session_id: author, items: items.length, revision: plan.revision },
    causation,
  );
}
