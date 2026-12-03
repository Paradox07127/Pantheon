import {
  canonical,
  DomainError,
  requireThat,
  type Event,
  type LandingItem,
  type PlanItem,
  type PlanMilestone,
  type Principal,
  type ProjectPlan,
  type Review,
  type Session,
  type SessionTurn,
} from '@pantheon/domain';
import {
  inputSchemas,
  type ChangeRow,
  type Command,
  type PlanItemView,
  type PlanRevision,
  type ProjectPlanHistory,
  type ProjectPlanResult,
  type ProjectPlanView,
  type WorkbenchSession,
} from '@pantheon/protocol';
import { projectChanges } from './changes.js';
import {
  projectAccess,
  revision,
  userOnly,
  type ControlContext,
  type Handler,
  type Preparers,
} from './context.js';
import { planItemEvidence } from './evidence-level.js';
import { gateFailed } from './landing.js';
import {
  closeMilestones,
  mergeOf,
  milestoneCheck,
  milestoneStates,
  recordDone,
  recordPlan,
  requireUnlocked,
  withDueCheck,
  writeMilestones,
} from './milestone-gate.js';
import { latestEvent } from './needs-you-item.js';
import { needsYou } from './needs-you.js';
import { landedSince } from './project-brief.js';
import { firstBlockingFinding, latestReviewForEvidence, reviewsSinceLanding } from './review.js';
import { blockedWait } from './run-state.js';
import { sessionStall } from './session-stall.js';
import { sessionList } from './workbench-session-list.js';

const TABLE = 'project_plans';

const duplicate = (ids: string[]) => ids.find((each, index) => ids.indexOf(each) !== index);

function itemAcceptance(ctx: ControlContext, item: PlanItem): string[] {
  return (
    item.acceptance ?? [
      ...new Set(
        (item.session_ids ?? []).flatMap(
          (id) => ctx.store.get<Session>('sessions', id)?.contract?.acceptance ?? [],
        ),
      ),
    ]
  );
}

function sameMembers(left: string[], right: string[]): boolean {
  const before = new Set(left);
  const after = new Set(right);
  return before.size === after.size && [...before].every((value) => after.has(value));
}

function onCycle(items: { id: string; depends_on?: string[] }[]): string | undefined {
  const dependsOn = new Map(items.map((item) => [item.id, item.depends_on ?? []]));
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (itemId: string): string | undefined => {
    if (state.get(itemId) === 'done') return;
    if (state.get(itemId) === 'visiting') return itemId;
    state.set(itemId, 'visiting');
    for (const each of dependsOn.get(itemId) ?? []) {
      const found = visit(each);
      if (found) return found;
    }
    state.set(itemId, 'done');
  };
  for (const item of items) {
    const found = visit(item.id);
    if (found) return found;
  }
}

function nameable(ctx: ControlContext, callerId: string, projectId: string, sessionId: string) {
  if (sessionId === callerId) return true;
  const session = ctx.store.get<Session>('sessions', sessionId);
  if (session?.project_id !== projectId) return false;
  if (session.conductor) return true;
  const spawner =
    session.spawned_by && ctx.store.get<Session>('sessions', session.spawned_by.session_id);
  return Boolean(spawner?.conductor);
}

export function projectPlanHistory(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
  limit?: number,
): ProjectPlanHistory {
  projectAccess(ctx, p, projectId, 'project.read');
  ctx.store.must('projects', projectId);
  const rows = ctx.store
    .statement(
      'SELECT data FROM project_plan_revisions WHERE project_id=? ORDER BY revision DESC LIMIT ?',
    )
    .all(projectId, limit ?? -1);
  return { revisions: rows.map((row) => JSON.parse(row.data as string) as PlanRevision) };
}

type PlanRows = Pick<ProjectPlan, 'milestones' | 'items'>;

function writableMilestones(milestones: PlanMilestone[]) {
  return milestones.map(({ id, title, checks }) => ({ id, title, ...(checks ? { checks } : {}) }));
}

function writableItems(items: PlanItem[]) {
  return items.map(({ accepted: _accepted, named_at: _named, ...item }) => item);
}

function pendingEdits<T extends { id: string }>(base: T[], proposed: T[], current: T[]) {
  const byId = (rows: T[]) => new Map(rows.map((row) => [row.id, row]));
  const old = byId(base);
  const next = byId(proposed);
  const live = byId(current);
  const put = proposed
    .filter((row) => canonical(old.get(row.id)) !== canonical(row))
    .map((r) => r.id);
  const remove = base.filter((row) => !next.has(row.id)).map((row) => row.id);
  const overlap = [...put, ...remove].filter((id) => {
    const value = canonical(live.get(id));
    return value !== canonical(old.get(id)) && value !== canonical(next.get(id));
  });
  const oldOrder = base.map((row) => row.id).filter((id) => next.has(id));
  const order = proposed.map((row) => row.id);
  if (canonical(order) === canonical(oldOrder)) return { put, remove, overlap };
  const sharedOrder = (rows: T[]) =>
    canonical(
      rows.map((row) => row.id).filter((id) => old.has(id) && next.has(id) && live.has(id)),
    );
  const liveOrder = sharedOrder(current);
  return {
    put,
    remove,
    overlap,
    order,
    ...(liveOrder !== sharedOrder(base) && liveOrder !== sharedOrder(proposed)
      ? { order_conflict: true }
      : {}),
  };
}

function planConflict(
  ctx: ControlContext,
  projectId: string,
  current: ProjectPlan | undefined,
  expected: number | null,
  proposed: PlanRows,
) {
  const revision = current?.revision ?? 0;
  const details: Record<string, unknown> = {
    expected_revision: expected,
    current_revision: revision,
  };
  const history =
    expected !== null && expected > 0 && expected < revision
      ? ctx.store
          .statement('SELECT data FROM project_plan_revisions WHERE project_id=? AND revision=?')
          .get(projectId, expected)
      : undefined;
  const base: PlanRows | undefined =
    expected === 0
      ? { milestones: [], items: [] }
      : history
        ? (JSON.parse(history.data as string) as PlanRows)
        : undefined;
  if (base) {
    details.pending_edits = {
      milestones: pendingEdits(
        writableMilestones(base.milestones),
        proposed.milestones,
        writableMilestones(current?.milestones ?? []),
      ),
      items: pendingEdits(
        writableItems(base.items),
        proposed.items,
        writableItems(current?.items ?? []),
      ),
    };
  }
  details.current_plan = current
    ? { milestones: writableMilestones(current.milestones), items: writableItems(current.items) }
    : null;
  const maxBytes = 16_384;
  if (Buffer.byteLength(JSON.stringify(details)) > maxBytes) {
    delete details.current_plan;
    if (Buffer.byteLength(JSON.stringify(details)) > maxBytes) delete details.pending_edits;
  }
  return new DomainError(
    'revision_conflict',
    `Project plan revision is ${revision}. Call read_state, reapply your changes to its current plan and retry with expected_revision set to plan.revision (0 for a new plan).`,
    details,
  );
}

const setPlan: Handler = (ctx, p, command): ProjectPlanResult => {
  requireThat(p.role === 'conductor', 'permission_denied', 'A conductor session only');
  const projectId = p.project_id ?? '';
  projectAccess(ctx, p, projectId, command.type);
  const input = inputSchemas['conductor.plan_set'].parse(command.input);
  const before = ctx.store.get<ProjectPlan>(TABLE, projectId);
  const currentRevision = before?.revision ?? 0;
  const expectedRevision = command.expected_revision;
  const legacyWrite = expectedRevision === null;
  if (
    legacyWrite
      ? before && (before.revision_required || before.session_id !== p.session_id)
      : expectedRevision !== currentRevision
  ) {
    throw planConflict(ctx, projectId, before, expectedRevision, input);
  }
  const milestoneIds = input.milestones.map((each) => each.id);
  const itemIds = input.items.map((each) => each.id);
  const twiceMilestone = duplicate(milestoneIds);
  requireThat(!twiceMilestone, 'invalid_input', `Milestone id ${twiceMilestone} appears twice`);
  const twiceItem = duplicate(itemIds);
  requireThat(!twiceItem, 'invalid_input', `Item id ${twiceItem} appears twice`);
  for (const item of input.items) {
    requireThat(
      item.milestone === undefined || milestoneIds.includes(item.milestone),
      'invalid_input',
      `Item ${item.id} names milestone ${item.milestone}, which the plan does not have`,
    );
    const missing = item.depends_on?.find((each) => !itemIds.includes(each));
    requireThat(
      !missing,
      'invalid_input',
      `Item ${item.id} depends on ${missing}, which the plan does not have`,
    );
    const twiceSession = duplicate(item.session_ids ?? []);
    requireThat(
      !twiceSession,
      'invalid_input',
      `Item ${item.id} names session ${twiceSession} twice`,
    );
    const foreign = item.session_ids?.find(
      (each) => !nameable(ctx, p.session_id!, projectId, each),
    );
    requireThat(
      !foreign,
      'invalid_input',
      `Item ${item.id} names session ${foreign}, which is not you, a main agent or a session a main agent spawned in this project`,
    );
  }
  const cyclic = onCycle(input.items);
  requireThat(!cyclic, 'invalid_input', `Item ${cyclic} depends on itself through depends_on`);
  const kept = before?.items.find((item) => item.accepted && !itemIds.includes(item.id));
  requireThat(
    !kept,
    'invalid_input',
    `The user accepted item ${kept?.id}; keep it in the plan, marked dropped if you give it up`,
  );
  const now = new Date(ctx.store.now()).toISOString();
  const items = input.items.map((item): PlanItem => {
    const old = before?.items.find((each) => each.id === item.id);
    if (old?.accepted) {
      requireThat(
        sameMembers(itemAcceptance(ctx, old), itemAcceptance(ctx, item)) &&
          sameMembers(old.depends_on ?? [], item.depends_on ?? []),
        'invalid_input',
        `The user accepted item ${item.id} with different requirements or dependencies. Keep the accepted item and add the revised work under a new id, or ask the user to withdraw acceptance before editing it.`,
      );
    }
    const named = item.session_ids?.length
      ? {
          named_at: Object.fromEntries(
            item.session_ids.map((each) => [each, old?.named_at?.[each] ?? now]),
          ),
        }
      : {};
    return { ...item, ...named, ...(old?.accepted ? { accepted: old.accepted } : {}) };
  });
  const merges = ctx.store.kindEvents(projectId, ['session.merged']);
  const closed = closeMilestones(
    {
      milestones: input.milestones.map(({ id, title, checks }): PlanMilestone => {
        const old = before?.milestones.find((each) => each.id === id);
        const sameChecks = canonical(old?.checks ?? null) === canonical(checks ?? null);
        return {
          id,
          title,
          ...(checks ? { checks } : {}),
          ...(old?.require_user_accept ? { require_user_accept: true } : {}),
          ...(old?.done ? { done: old.done } : {}),
          ...(sameChecks && old?.check_run ? { check_run: old.check_run } : {}),
        };
      }),
      items,
    },
    merges,
    now,
  );
  for (const item of items) {
    const old = before?.items.find((each) => each.id === item.id);
    if (item.session_ids?.some((each) => !old?.session_ids?.includes(each)))
      requireUnlocked({ milestones: closed }, item);
  }
  const milestones = withDueCheck(ctx, projectId, { milestones: closed, items }, merges);
  const value: ProjectPlan = {
    id: projectId,
    revision: 1,
    project_id: projectId,
    session_id: p.session_id!,
    ...(!legacyWrite ? { revision_required: true as const } : {}),
    milestones,
    items,
    updated_at: now,
  };
  const plan = before
    ? ctx.store.update(TABLE, value, before.revision)
    : ctx.store.insert(TABLE, value);
  recordPlan(ctx, before, plan, plan.session_id);
  ctx.store.event(
    'project.plan_updated',
    plan,
    projectId,
    { session_id: plan.session_id, items: items.length, revision: plan.revision },
    command.command_id,
  );
  recordDone(ctx, before?.milestones ?? [], plan, command.command_id);
  return { revision: plan.revision, plan };
};

function userPlan(
  ctx: ControlContext,
  p: Principal,
  command: Command,
  projectId: string,
  milestoneId: string,
) {
  projectAccess(ctx, p, projectId, command.type);
  const before = ctx.store.must<ProjectPlan>(TABLE, projectId);
  revision(ctx, command, before);
  requireThat(
    before.milestones.some((each) => each.id === milestoneId),
    'not_found',
    `The plan has no milestone ${milestoneId}`,
  );
  return before;
}

const requireMilestone: Handler = (ctx, p, command): ProjectPlanResult => {
  userOnly(p);
  const input = inputSchemas['project.plan.milestone.require'].parse(command.input);
  const before = userPlan(ctx, p, command, input.project_id, input.milestone_id);
  const milestones = before.milestones.map((milestone): PlanMilestone => {
    if (milestone.id !== input.milestone_id) return milestone;
    const { require_user_accept: _required, ...rest } = milestone;
    return input.required ? { ...rest, require_user_accept: true } : rest;
  });
  const merges = ctx.store.kindEvents(before.project_id, ['session.merged']);
  const plan = writeMilestones(ctx, before, milestones, merges, 'user', command.command_id);
  ctx.store.event(
    'project.milestone_required',
    plan,
    plan.project_id,
    { milestone_id: input.milestone_id, required: input.required },
    command.command_id,
  );
  return { revision: plan.revision, plan };
};

const acceptMilestone: Handler = (ctx, p, command): ProjectPlanResult => {
  userOnly(p);
  const input = inputSchemas['project.plan.milestone.accept'].parse(command.input);
  const before = userPlan(ctx, p, command, input.project_id, input.milestone_id);
  const merges = ctx.store.kindEvents(before.project_id, ['session.merged']);
  const { milestone, state } = milestoneStates(before, merges).find(
    (each) => each.milestone.id === input.milestone_id,
  )!;
  requireThat(
    state === 'waiting_you',
    'invalid_state',
    `Milestone "${milestone.title}" is ${state}; only a milestone waiting for you can be accepted`,
  );
  const at = iso(ctx.store.now());
  const milestones = before.milestones.map((each) =>
    each.id === milestone.id ? { ...each, done: { at, by: 'user' as const } } : each,
  );
  const plan = writeMilestones(ctx, before, milestones, merges, 'user', command.command_id);
  return { revision: plan.revision, plan };
};

const recheckMilestone: Handler = (ctx, p, command): ProjectPlanResult => {
  userOnly(p);
  const input = inputSchemas['project.plan.milestone.recheck'].parse(command.input);
  const before = userPlan(ctx, p, command, input.project_id, input.milestone_id);
  const merges = ctx.store.kindEvents(before.project_id, ['session.merged']);
  const { milestone, state } = milestoneStates(before, merges).find(
    (each) => each.milestone.id === input.milestone_id,
  )!;
  requireThat(
    state === 'check_failed',
    'invalid_state',
    `Milestone "${milestone.title}" is ${state}; only a milestone whose check failed can be checked again`,
  );
  const milestones = before.milestones.map((each) => {
    if (each !== milestone) return each;
    const { check_run: _run, ...rest } = each;
    return rest;
  });
  const plan = writeMilestones(ctx, before, milestones, merges, 'user', command.command_id);
  return { revision: plan.revision, plan };
};

const acceptItem: Handler = (ctx, p, command): ProjectPlanResult => {
  userOnly(p);
  const input = inputSchemas['project.plan.accept'].parse(command.input);
  projectAccess(ctx, p, input.project_id, command.type);
  const before = ctx.store.must<ProjectPlan>(TABLE, input.project_id);
  revision(ctx, command, before);
  requireThat(
    before.items.some((item) => item.id === input.item_id),
    'not_found',
    `The plan has no item ${input.item_id}`,
  );
  const updated_at = new Date(ctx.store.now()).toISOString();
  const items = before.items.map((item) => {
    if (item.id !== input.item_id) return item;
    const { accepted: _accepted, ...rest } = item;
    return input.accepted ? { ...rest, accepted: { at: updated_at } } : rest;
  });
  const plan = ctx.store.update(TABLE, { ...before, items, updated_at }, before.revision);
  recordPlan(ctx, before, plan, 'user');
  ctx.store.event(
    'project.plan_accepted',
    plan,
    plan.project_id,
    { item_id: input.item_id, accepted: input.accepted },
    command.command_id,
  );
  return { revision: plan.revision, plan };
};

export const projectPlanPreparers: Preparers = {
  'conductor.plan_set': () => setPlan,
  'project.plan.accept': () => acceptItem,
  'project.plan.milestone.require': () => requireMilestone,
  'project.plan.milestone.accept': () => acceptMilestone,
  'project.plan.milestone.recheck': () => recheckMilestone,
};

type GateResults = NonNullable<LandingItem['gate_results']>;
type Diff = NonNullable<PlanItemView['diff']>;

interface SessionPlace {
  session_id: string;
  stage: PlanItemView['stage'];
  status: PlanItemView['status'];
  rank: number;
  change?: ChangeRow;
  listed?: WorkbenchSession;
  merged?: Event;
}

const STAGE_RANK: Partial<Record<PlanItemView['stage'], number>> = {
  landed: 0,
  merge: 2,
  review: 3,
  checks: 4,
  write: 5,
};
const FAILED_RANK = 6;
const ABANDONED_RANK = 7;

interface PlanFacts {
  reviews: Review[];
  rows: Map<string, ChangeRow>;
  listed: Map<string, WorkbenchSession>;
  merges: Event[];
  checked: Event[];
  notices: Event[];
}

const iso = (at: number) => new Date(at).toISOString();

function sessionPlace(
  ctx: ControlContext,
  item: PlanItem,
  sessionId: string,
  facts: PlanFacts,
): SessionPlace {
  const merged = mergeOf(item, sessionId, facts.merges);
  const change = facts.rows.get(`session:${sessionId}`),
    listed = facts.listed.get(sessionId);
  const known = {
    session_id: sessionId,
    ...(change ? { change } : {}),
    ...(listed ? { listed } : {}),
  };
  if (merged) return { ...known, merged, stage: 'landed', status: 'merged', rank: 0 };
  const session = ctx.store.get<Session>('sessions', sessionId);
  if (!session || session.state === 'closed' || session.outcome === 'discarded')
    return { ...known, stage: 'abandoned', status: 'abandoned', rank: ABANDONED_RANK };
  const status = change?.status ?? (session.state === 'running' ? 'running' : 'not_started');
  const stage: PlanItemView['stage'] = change?.landing
    ? 'merge'
    : change?.review &&
        (change.review.state === 'running' ||
          change.review.blocking_open > 0 ||
          change.review.rejection)
      ? 'review'
      : change?.gate.state === 'running' || change?.gate.state === 'failed'
        ? 'checks'
        : status === 'ready'
          ? 'merge'
          : 'write';
  const rank = status === 'failed' ? FAILED_RANK : change?.landing ? 1 : STAGE_RANK[stage]!;
  return { ...known, stage, status, rank };
}

const runVerdict = (checked: Event): PlanItemView['gate_runs'][number] => {
  const results = (checked.payload as { results?: GateResults }).results ?? [];
  return results.some(gateFailed)
    ? 'failed'
    : results.every((result) => result.state === 'skipped')
      ? 'skipped'
      : 'passed';
};

function placeFailure(
  ctx: ControlContext,
  place: SessionPlace,
  facts: PlanFacts,
): PlanItemView['failure'] {
  const { listed } = place;
  const lastCheck =
    listed?.gate?.state === 'stale'
      ? undefined
      : facts.checked.findLast((event) => event.aggregate_id === place.session_id);
  const failedStep = (lastCheck?.payload as { results?: GateResults } | undefined)?.results?.find(
    gateFailed,
  )?.name;
  const blocked =
    listed && blockedWait(ctx, place.session_id, listed, Date.parse(listed.last_activity_at));
  const runFailedLater =
    listed?.gate?.state === 'failed' &&
    listed.gate.finished_at !== undefined &&
    lastCheck !== undefined &&
    Date.parse(listed.gate.finished_at) > lastCheck.created_at;
  const open =
    !failedStep && !listed?.last_turn?.error && !blocked
      ? firstBlockingFinding(ctx, reviewsSinceLanding(ctx, place.session_id))
      : undefined;
  const found =
    failedStep && lastCheck && !runFailedLater
      ? { reason: failedStep, at: lastCheck.created_at }
      : listed?.last_turn?.error
        ? {
            reason: listed.last_turn.error,
            at:
              latestEvent(ctx, listed.last_turn.id, 'turn.failed')?.created_at ??
              Date.parse(listed.last_activity_at),
          }
        : runFailedLater
          ? { reason: 'gate_failed', at: Date.parse(listed.gate!.finished_at!) }
          : blocked
            ? { reason: blocked.reason, at: blocked.since }
            : open
              ? {
                  reason: open.finding.impact,
                  at:
                    (
                      latestEvent(ctx, open.review.id, 'review.completed') ??
                      latestEvent(ctx, open.review.id, 'review.failed')
                    )?.created_at ??
                    ctx.store.eventSpan(open.review.id)?.first ??
                    Date.parse(listed!.last_activity_at),
                }
              : undefined;
  if (!found) return;
  const told = facts.notices.some(
    (event) => event.aggregate_id === place.session_id && event.created_at >= found.at,
  );
  return { reason: found.reason, at: iso(found.at), handled_by: told ? 'main_agent' : 'you' };
}

function itemView(ctx: ControlContext, item: PlanItem, facts: PlanFacts): PlanItemView {
  const sessionIds = item.session_ids ?? [];
  if (!sessionIds.length)
    return {
      ...item,
      stage: item.dropped ? 'dropped' : 'plan',
      status: 'not_started',
      gate_runs: [],
      ...(item.accepted ? { evidence: { level: 'accepted' } } : {}),
    };
  const place = sessionIds
    .map((each) => sessionPlace(ctx, item, each, facts))
    .reduce((best, each) => (each.rank < best.rank ? each : best));
  const { change, listed, merged } = place;
  const diff = merged
    ? (({ files, additions, deletions }) => ({ files, additions, deletions }))(
        merged.payload as Diff,
      )
    : change?.changes;
  const checks = facts.checked.filter((event) => event.aggregate_id === place.session_id);
  if (listed?.gate?.state === 'stale') checks.pop();
  const open = place.stage !== 'landed' && place.stage !== 'abandoned';
  const failure = open ? placeFailure(ctx, place, facts) : undefined;
  const session = ctx.store.get<Session>('sessions', place.session_id);
  const stall =
    open && session?.state === 'running' && listed?.last_turn?.state === 'running'
      ? sessionStall(ctx, session, ctx.store.get<SessionTurn>('session_turns', listed.last_turn.id))
      : undefined;
  const landing = merged?.payload as { head_sha?: string; source?: string } | undefined;
  const review = landing?.head_sha
    ? latestReviewForEvidence(
        ctx,
        facts.reviews.filter(
          (each) =>
            each.session_id === place.session_id &&
            each.range?.to_sha === landing.head_sha &&
            (!landing.source || each.range?.source === landing.source),
        ),
      )
    : undefined;
  const lastCheck = merged && checks.findLast((event) => event.created_at <= merged.created_at);
  const evidence = planItemEvidence({
    landed: Boolean(merged),
    accepted: Boolean(item.accepted),
    ...(lastCheck ? { gate: runVerdict(lastCheck) } : {}),
    ...(review ? { review } : {}),
    ...(landing?.head_sha ? { landed_head: landing.head_sha } : {}),
    ...(session ? { writer: session.runtime } : {}),
  });
  const acceptance = itemAcceptance(ctx, item);
  return {
    ...item,
    ...(acceptance.length || item.acceptance ? { acceptance } : {}),
    stage: item.dropped ? 'dropped' : place.stage,
    status: place.status,
    session_id: place.session_id,
    ...(change ? { change } : {}),
    ...(diff ? { diff } : {}),
    gate_runs: checks.slice(-5).map(runVerdict),
    ...(failure ? { failure } : {}),
    ...(stall !== undefined ? { stuck_since: iso(stall) } : {}),
    ...(evidence ? { evidence } : {}),
  };
}

function latestLanding(
  ctx: ControlContext,
  projectId: string,
  merges: Event[],
): ProjectPlanView['latest_landing'] {
  const landing = landedSince(ctx, projectId, 0).reduce<
    ReturnType<typeof landedSince>[number] | undefined
  >((best, each) => (!best || each.finished_at! > best.finished_at! ? each : best), undefined);
  const merge = merges.at(-1);
  if (merge && (!landing || merge.created_at >= landing.finished_at!)) {
    const payload = merge.payload as { to_sha?: string; branch?: string };
    const session = ctx.store.get<Session>('sessions', merge.aggregate_id);
    return {
      sha: payload.to_sha ?? '',
      title: session?.title ?? payload.branch ?? '',
      at: iso(merge.created_at),
    };
  }
  if (landing)
    return {
      sha: landing.to_sha ?? '',
      title: landing.message ?? landing.branch,
      at: iso(landing.finished_at!),
    };
}

export function projectPlanView(
  ctx: ControlContext,
  principal: Principal,
  projectId: string,
): ProjectPlanView {
  projectAccess(ctx, principal, projectId, 'project.read');
  ctx.store.must('projects', projectId);
  const reader: Principal = { id: principal.id, role: 'user' };
  const changes = projectChanges(ctx, reader, projectId, needsYou(ctx, reader, projectId).items);
  const merges = ctx.store.kindEvents(projectId, ['session.merged']);
  const latest = latestLanding(ctx, projectId, merges);
  const landing = latest ? { latest_landing: latest } : {};
  const plan = ctx.store.get<ProjectPlan>(TABLE, projectId);
  if (!plan) return { plan: null, unplanned: changes, ...landing };
  const facts: PlanFacts = {
    reviews: merges.length
      ? ctx.store
          .list<Review>('reviews')
          .filter((review) => review.project_id === projectId && review.session_id && review.range)
      : [],
    rows: new Map(changes.map((row) => [row.id, row])),
    listed: new Map(sessionList(ctx, reader, projectId, 'cached').map((each) => [each.id, each])),
    merges,
    checked: ctx.store.kindEvents(projectId, ['session.gate_checked']),
    notices: ctx.store.kindEvents(projectId, ['session.spawner_notified']),
  };
  const planned = new Set(plan.items.flatMap((item) => item.session_ids ?? []));
  const conductor = ctx.store.get<Session>('sessions', plan.session_id);
  return {
    plan: {
      session_id: plan.session_id,
      conductor_open:
        !!conductor && conductor.state !== 'closed' && conductor.outcome !== 'discarded',
      revision: plan.revision,
      updated_at: plan.updated_at,
      milestones: milestoneStates(plan, merges).map(({ milestone, state }) => ({
        id: milestone.id,
        title: milestone.title,
        state,
        ...(milestone.require_user_accept ? { require_user_accept: true as const } : {}),
        ...(milestone.done ? { done_at: milestone.done.at } : {}),
        ...(milestone.checks?.length ? { check: milestoneCheck(milestone) } : {}),
        ...(milestone.check_run ? { check_run: milestone.check_run } : {}),
      })),
      items: plan.items.map((item) => itemView(ctx, item, facts)),
    },
    unplanned: changes.filter(
      (row) => row.kind !== 'session' || !planned.has(row.id.slice('session:'.length)),
    ),
    ...landing,
  };
}
