import { afterEach, expect, it, vi } from 'vitest';
import {
  id,
  type DomainError,
  type Principal,
  type ProjectPlan,
  type Session,
} from '@pantheon/domain';
import { command, type CommandType, type ProjectPlanResult } from '@pantheon/protocol';
import type { ControlContext } from '../../packages/control/dist/context.js';
import { recoverMilestoneChecks } from '../../packages/control/dist/milestone-gate.js';
import { settle, user } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;
type PlanInput = {
  milestones: { id: string; title: string; checks?: { name: string; argv: string[] }[] }[];
  items: Record<string, unknown>[];
};

afterEach(() => {
  vi.restoreAllMocks();
});

const principalOf = (f: Fixture, sessionId: string, role: Principal['role']): Principal => ({
  id: `session:${sessionId}`,
  role,
  project_id: f.project.id,
  session_id: sessionId,
  expires_at: f.store.now() + 60000,
});

async function openConductor(f: Fixture) {
  const session = await f.call<Promise<Session>>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    input: 'Ship the export',
    purpose: 'conductor',
  });
  await settle(f, session);
  return session;
}

/** The error a command throws, whether it runs at once or after reading git. */
async function refusal(run: () => unknown): Promise<DomainError> {
  try {
    await run();
  } catch (error) {
    return error as DomainError;
  }
  throw new Error('Expected the command to fail');
}

const exportPlan: PlanInput = {
  milestones: [{ id: 'export', title: 'Export ships' }],
  items: [
    { id: 'parser', title: 'Parse the export format', milestone: 'export' },
    {
      id: 'writer',
      title: 'Write the export file',
      milestone: 'export',
      depends_on: ['parser'],
      acceptance: ['The file opens in the viewer'],
    },
  ],
};

const writePlan = (
  f: Fixture,
  sessionId: string,
  plan: PlanInput,
  expectedRevision: number | null = null,
) =>
  f.call<Promise<ProjectPlanResult>>(
    'conductor.plan_set',
    plan,
    expectedRevision,
    principalOf(f, sessionId, 'conductor'),
  );

async function planFixture() {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const write = (plan: PlanInput, session: Session = conductor, revision: number | null = null) =>
    writePlan(f, session.id, plan, revision);
  const readState = (session: Session = conductor) =>
    f.call<Promise<{ plan: ProjectPlan | null }>>(
      'conductor.state',
      {},
      null,
      principalOf(f, session.id, 'conductor'),
    );
  const stored = () => f.store.get<ProjectPlan>('project_plans', f.project.id);
  const accept = (itemId: string, accepted = true, principal: Principal = user) =>
    f.call<Promise<ProjectPlanResult>>(
      'project.plan.accept',
      { project_id: f.project.id, item_id: itemId, accepted },
      stored()?.revision ?? null,
      principal,
    );
  /** A session row of the project, spawned by the given session when there is one. */
  const sessionRow = (spawner?: Session, extra: Partial<Session> = {}) =>
    f.store.insert<Session>('sessions', {
      id: id(),
      revision: 1,
      project_id: f.project.id,
      runtime: f.adapter.name,
      state: 'open',
      turn_count: 0,
      ...(spawner ? { spawned_by: { session_id: spawner.id } } : {}),
      ...extra,
    });
  return { f, conductor, write, readState, stored, accept, sessionRow };
}

it('stores the plan a main agent writes and gives the same plan back through read_state', async () => {
  const { f, conductor, write, readState } = await planFixture();
  expect((await readState()).plan).toBeNull();

  const receipt = await write(exportPlan);

  expect(receipt.revision).toBe(1);
  expect(receipt.plan).toEqual({
    id: f.project.id,
    revision: 1,
    project_id: f.project.id,
    session_id: conductor.id,
    milestones: exportPlan.milestones,
    items: exportPlan.items,
    updated_at: expect.any(String),
  });
  expect((await readState()).plan).toEqual(receipt.plan);
  expect(
    f.store.kindEvents(f.project.id, ['project.plan_updated']).map((event) => event.payload),
  ).toEqual([{ session_id: conductor.id, items: 2, revision: 1 }]);
});

it('preserves concurrent conductors’ edits across a stale replacement, a merge and a replay', async () => {
  const { f, conductor, write, readState, sessionRow, stored } = await planFixture();
  const other = sessionRow(undefined, { conductor: true });
  const actor = principalOf(f, conductor.id, 'conductor');
  expect(await refusal(() => write(exportPlan, other, 1))).toMatchObject({
    code: 'revision_conflict',
    details: { current_revision: 0, current_plan: null },
  });
  const create = command(actor.id, 'conductor.plan_set', exportPlan, 0);
  const created = await f.control.execute(actor, create);
  const changed = { ...exportPlan, items: [...exportPlan.items, { id: 'test', title: 'Test' }] };
  const docs = { id: 'docs', title: 'Document the export' };
  const history = () => f.control.projectPlanHistory(user, f.project.id).revisions;
  const events = () => f.store.kindEvents(f.project.id, ['project.plan_updated']);

  expect(await refusal(() => write(exportPlan, other, 0))).toMatchObject({
    code: 'revision_conflict',
    details: { expected_revision: 0, current_revision: 1 },
  });
  const firstRead = (await readState(conductor)).plan!;
  const secondRead = (await readState(other)).plan!;
  expect(secondRead).toEqual(firstRead);
  await write(changed, conductor, firstRead.revision);
  const stale = { ...exportPlan, items: [...exportPlan.items, docs] };
  expect(await refusal(() => write(stale, other, secondRead.revision))).toMatchObject({
    code: 'revision_conflict',
    details: {
      expected_revision: 1,
      current_revision: 2,
      current_plan: changed,
      pending_edits: {
        items: { put: ['docs'], remove: [], overlap: [], order: ['parser', 'writer', 'docs'] },
      },
    },
    message: expect.stringContaining('read_state'),
  });
  expect(await refusal(() => write(stale, other))).toMatchObject({ code: 'revision_conflict' });
  expect(history()).toHaveLength(2);
  expect(events()).toHaveLength(2);
  const current = (await readState(other)).plan!;
  const merged = await write(
    {
      milestones: current.milestones,
      items: [...current.items.map((item) => ({ ...item })), docs],
    },
    other,
    current.revision,
  );
  expect(merged.plan.items.map((item) => item.id)).toEqual(['parser', 'writer', 'test', 'docs']);
  expect(await refusal(() => write(stale, other))).toMatchObject({ code: 'revision_conflict' });
  expect(await f.control.execute(actor, { ...create, command_id: id() })).toEqual(created);
  expect(stored()).toEqual(merged.plan);
  expect(history()).toHaveLength(3);
  expect(events()).toHaveLength(3);
});

it('keeps an item the user accepted: a plan without it is refused, one marking it dropped is stored and the acceptance stays', async () => {
  const { write, accept, stored } = await planFixture();
  await write(exportPlan);
  await accept('parser');
  const acceptedAt = stored()!.items[0]!.accepted;
  expect(acceptedAt).toEqual({ at: expect.any(String) });

  const refused = await refusal(() =>
    write({ ...exportPlan, items: [{ id: 'writer', title: 'Write the export file' }] }),
  );
  expect(refused).toMatchObject({
    code: 'invalid_input',
    message: expect.stringMatching(/parser.*dropped/),
  });
  expect(stored()!.revision).toBe(2);

  const renamed = await write({
    ...exportPlan,
    items: [{ id: 'parser', title: 'Parse the new export format' }, exportPlan.items[1]!],
  });
  expect(renamed.plan.items[0]).toEqual({
    id: 'parser',
    title: 'Parse the new export format',
    accepted: acceptedAt,
  });

  const dropped = await write({
    ...exportPlan,
    items: [{ id: 'parser', title: 'Parse the export format', dropped: true }],
  });
  expect(dropped.plan.items).toEqual([
    { id: 'parser', title: 'Parse the export format', dropped: true, accepted: acceptedAt },
  ]);
});

it('lets only the user accept an item, records it and takes the acceptance back', async () => {
  const { f, conductor, write, accept, stored } = await planFixture();
  await write(exportPlan);

  const byAgent = await refusal(() =>
    accept('parser', true, principalOf(f, conductor.id, 'conductor')),
  );
  expect(byAgent.code).toBe('permission_denied');
  expect((await refusal(() => accept('lexer'))).code).toBe('not_found');

  const accepted = await accept('parser');
  expect(accepted.revision).toBe(2);
  expect(accepted.plan.items[0]).toMatchObject({
    id: 'parser',
    accepted: { at: expect.any(String) },
  });
  const withdrawn = await accept('parser', false);
  expect(withdrawn.plan.items[0]).not.toHaveProperty('accepted');
  expect(stored()).toEqual(withdrawn.plan);
  expect(
    f.store.kindEvents(f.project.id, ['project.plan_accepted']).map((event) => event.payload),
  ).toEqual([
    { item_id: 'parser', accepted: true },
    { item_id: 'parser', accepted: false },
  ]);
});

const stagedPlan: PlanInput = {
  milestones: [
    { id: 'first', title: 'Parser ships' },
    { id: 'second', title: 'Writer ships' },
  ],
  items: [
    { id: 'parser', title: 'Parse the export format', milestone: 'first' },
    { id: 'writer', title: 'Write the export file', milestone: 'second' },
  ],
};

it('refuses a plan write that names a new session on an item behind an unfinished milestone', async () => {
  const { conductor, write, sessionRow, stored } = await planFixture();
  await write(stagedPlan);
  const worker = sessionRow(conductor);
  const withSession = (itemId: string) => ({
    ...stagedPlan,
    items: stagedPlan.items.map((item) =>
      item.id === itemId ? { ...item, session_ids: [worker.id] } : item,
    ),
  });

  expect(await refusal(() => write(withSession('writer')))).toMatchObject({
    code: 'invalid_state',
    message: expect.stringContaining('Parser ships'),
  });
  await write({
    ...stagedPlan,
    items: [stagedPlan.items[0]!, { ...stagedPlan.items[1]!, title: 'Write the file' }],
  });
  await write(withSession('parser'));

  expect(stored()!.items[0]!.session_ids).toEqual([worker.id]);
});

it('waits for the user on a milestone that needs the user, keeps the switch across plan writes and lets only the user accept', async () => {
  const { f, conductor, write, stored } = await planFixture();
  await write(stagedPlan);
  const asConductor = principalOf(f, conductor.id, 'conductor');
  const milestoneCommand = (type: CommandType, input: Record<string, unknown>, principal = user) =>
    f.call<Promise<ProjectPlanResult>>(
      type,
      { project_id: f.project.id, milestone_id: 'first', ...input },
      stored()!.revision,
      principal,
    );
  const states = async () => {
    await f.prefetch();
    return f.control.projectPlan(user, f.project.id).plan!.milestones.map((each) => each.state);
  };
  const waiting = () =>
    f.control.needsYou(user, f.project.id).items.filter((item) => item.kind === 'milestone_accept');

  for (const principal of [asConductor, { ...asConductor, role: 'planner' as const }]) {
    expect(
      (
        await refusal(() =>
          milestoneCommand('project.plan.milestone.require', { required: true }, principal),
        )
      ).code,
    ).toBe('permission_denied');
    expect(
      (await refusal(() => milestoneCommand('project.plan.milestone.accept', {}, principal))).code,
    ).toBe('permission_denied');
  }
  await milestoneCommand('project.plan.milestone.require', { required: true });
  expect((await refusal(() => milestoneCommand('project.plan.milestone.accept', {}))).code).toBe(
    'invalid_state',
  );
  await write({
    ...stagedPlan,
    items: [{ ...stagedPlan.items[0]!, dropped: true }, stagedPlan.items[1]!],
  });

  expect(stored()!.milestones[0]).toEqual({
    id: 'first',
    title: 'Parser ships',
    require_user_accept: true,
  });
  expect(await states()).toEqual(['waiting_you', 'locked']);
  expect(waiting()).toMatchObject([
    {
      milestone: { id: 'first', title: 'Parser ships' },
      actions: [{ command: 'project.plan.milestone.accept', allowed: true }],
    },
  ]);

  const accepted = await milestoneCommand('project.plan.milestone.accept', {});

  expect(accepted.plan.milestones[0]).toMatchObject({ done: { by: 'user' } });
  expect(await states()).toEqual(['done', 'open']);
  expect(waiting()).toEqual([]);
  expect(
    f.store.kindEvents(f.project.id, ['project.milestone_done']).map((event) => event.payload),
  ).toEqual([{ milestone_id: 'first', by: 'user' }]);
  expect(
    f.control.projectPlanHistory(user, f.project.id).revisions.map((each) => each.author),
  ).toEqual(['user', conductor.id, 'user', conductor.id]);
});

it('fails the check of a milestone that a daemon restart interrupted', async () => {
  const { f, write, stored } = await planFixture();
  await write({
    milestones: [
      {
        id: 'first',
        title: 'Parser ships',
        checks: [{ name: 'Test', argv: ['sh', '-c', 'true'] }],
      },
    ],
    items: [],
  });
  expect(stored()!.milestones[0]!.check_run).toMatchObject({ started_at: expect.any(String) });

  recoverMilestoneChecks((f.control as unknown as { ctx: ControlContext }).ctx);

  await f.prefetch();
  expect(f.control.projectPlan(user, f.project.id).plan!.milestones[0]).toMatchObject({
    state: 'check_failed',
    check: { passed: 0, total: 1 },
    check_run: { error: 'daemon_restart', finished_at: expect.any(String) },
  });
});

it('keeps the plan after its main agent closes, and another main agent writes it on', async () => {
  const { f, conductor, write, readState } = await planFixture();
  await write(exportPlan);
  f.store.update(
    'sessions',
    { ...f.store.must<Session>('sessions', conductor.id), state: 'closed' },
    f.store.must<Session>('sessions', conductor.id).revision,
  );
  const next = await openConductor(f);

  const inherited = (await readState(next)).plan!;
  expect(inherited).toMatchObject({
    session_id: conductor.id,
    items: exportPlan.items,
  });
  const changed = { ...exportPlan, items: [exportPlan.items[0]!] };
  expect(await refusal(() => write(changed, next))).toMatchObject({
    code: 'revision_conflict',
    details: { expected_revision: null, current_revision: inherited.revision },
  });
  const { plan } = await write(changed, next, inherited.revision);

  expect(plan).toMatchObject({ session_id: next.id, revision: 2, items: [exportPlan.items[0]] });
});
