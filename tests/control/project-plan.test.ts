import { afterEach, expect, it, vi } from 'vitest';
import {
  id,
  type DomainError,
  type Principal,
  type ProjectPlan,
  type Session,
} from '@pantheon/domain';
import { command, type ProjectPlanResult } from '@pantheon/protocol';
import { settle, user } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;
type PlanInput = { milestones: { id: string; title: string }[]; items: Record<string, unknown>[] };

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

it('lets the original writer continue an unversioned legacy plan', async () => {
  const { f, write, stored } = await planFixture();

  await write(exportPlan);
  const second = await write({ ...exportPlan, items: [exportPlan.items[0]!] });

  expect(second.revision).toBe(2);
  expect(f.control.projectPlanHistory(user, f.project.id, 1).revisions[0]).toMatchObject({
    replan: true,
    changes: { removed: ['writer'], moved: [] },
  });
  expect(stored()).toMatchObject({ revision: 2, items: [exportPlan.items[0]] });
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

it('requires a new base after the user accepts an item', async () => {
  const { conductor, write, readState, accept } = await planFixture();
  await write(exportPlan, conductor, 0);
  const observed = (await readState()).plan!;
  await accept('parser');
  expect(await refusal(() => write(exportPlan, conductor, observed.revision))).toMatchObject({
    code: 'revision_conflict',
    details: { current_revision: 2 },
  });
  expect((await readState()).plan?.items[0]?.accepted).toBeDefined();
});

it('lists concurrent row and order edits and bounds recovery data for a large plan', async () => {
  const { conductor, write, readState } = await planFixture();
  const item = (id: string, title = id) => ({ id, title });
  const base = { milestones: [], items: ['a', 'b', 'c', 'd'].map((id) => item(id)) };
  await write(base, conductor, 0);
  const large = Array.from({ length: 12 }, () => 'x'.repeat(500));
  await write(
    {
      milestones: [],
      items: [
        { ...item('b'), acceptance: large },
        { ...item('c'), acceptance: large },
        { ...item('a'), acceptance: large },
        item('d', 'Live title'),
      ],
    },
    conductor,
    1,
  );
  const proposed = { milestones: [], items: [item('a'), item('c'), item('b')] };
  const conflict = await refusal(() => write(proposed, conductor, 1));
  expect(conflict.details).toMatchObject({
    current_revision: 2,
    pending_edits: {
      items: {
        put: [],
        remove: ['d'],
        overlap: ['d'],
        order: ['a', 'c', 'b'],
        order_conflict: true,
      },
    },
  });
  expect(conflict.details).not.toHaveProperty('current_plan');
  expect(Buffer.byteLength(JSON.stringify(conflict.details))).toBeLessThanOrEqual(16_384);
  expect((await readState()).plan?.items[0]?.acceptance).toEqual(large);
});

it('keeps each written plan and acceptance with its author, status changes and re-plans', async () => {
  const f = await workbenchFixture();
  const conductor = f.store.insert<Session>('sessions', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    runtime: f.adapter.name,
    conductor: true,
    state: 'open',
    turn_count: 0,
  });
  const write = (plan: PlanInput) => writePlan(f, conductor.id, plan);
  const first = await write(exportPlan);
  const second = await write({
    ...exportPlan,
    items: [{ ...exportPlan.items[0], dropped: true }, exportPlan.items[1]!],
  });
  const third = await write({
    milestones: [...exportPlan.milestones, { id: 'next', title: 'Next release' }],
    items: [{ ...exportPlan.items[0], dropped: true, milestone: 'next' }, exportPlan.items[1]!],
  });
  const acceptedAt = f.store.now() + 1000;
  vi.spyOn(f.store, 'now').mockReturnValue(acceptedAt);
  const fourth = await f.call<Promise<ProjectPlanResult>>(
    'project.plan.accept',
    {
      project_id: f.project.id,
      item_id: 'writer',
      accepted: true,
    },
    third.revision,
  );
  const read = (limit?: number) =>
    f.control.projectPlanHistory(user, f.project.id, limit).revisions;
  const revisions = read();
  expect(
    revisions.map(({ revision, author, milestones, items }) => ({
      revision,
      author,
      milestones,
      items,
    })),
  ).toEqual(
    [fourth, third, second, first].map(({ plan }, i) => ({
      revision: plan.revision,
      author: i === 0 ? 'user' : conductor.id,
      milestones: plan.milestones,
      items: plan.items,
    })),
  );
  expect(revisions.map((r) => r.replan)).toEqual([false, true, false, false]);
  expect(revisions[1]!.changes).toEqual({
    added: [],
    removed: [],
    status_changed: [],
    moved: [{ id: 'parser', from: 'export', to: 'next' }],
  });
  expect(revisions[2]!.changes.status_changed).toEqual([
    { id: 'parser', from: 'open', to: 'dropped' },
  ]);
  expect(revisions[0]!).toMatchObject({
    updated_at: new Date(acceptedAt).toISOString(),
    changes: { status_changed: [{ id: 'writer', from: 'open', to: 'accepted' }] },
  });
  expect(revisions[3]!.changes.added).toEqual(['parser', 'writer']);
  expect(read(2)).toEqual(revisions.slice(0, 2));
});

it('starts history at the next write to a plan that predates revision storage', async () => {
  const f = await workbenchFixture();
  f.store.insert<ProjectPlan>('project_plans', {
    id: f.project.id,
    project_id: f.project.id,
    revision: 7,
    session_id: 'earlier-session',
    updated_at: '2026-11-01T00:00:00.000Z',
    milestones: [],
    items: [{ id: 'one', title: 'First item' }],
  });
  const read = () => f.control.projectPlanHistory(user, f.project.id).revisions;
  expect(read()).toEqual([]);
  await f.call(
    'project.plan.accept',
    { project_id: f.project.id, item_id: 'one', accepted: true },
    7,
  );
  expect(read()).toMatchObject([
    {
      revision: 8,
      author: 'user',
      changes: {
        added: [],
        status_changed: [{ id: 'one', from: 'open', to: 'accepted' }],
      },
    },
  ]);
  const conductor = await openConductor(f);
  const stale = await refusal(() => writePlan(f, conductor.id, exportPlan, 7));
  expect(stale.details).toMatchObject({
    current_revision: 8,
    current_plan: { milestones: [], items: [{ id: 'one', title: 'First item' }] },
  });
  expect(stale.details).not.toHaveProperty('pending_edits');
});

it.each(['user', 'writer session'] as const)(
  'refuses conductor.plan_set from the %s',
  async (caller) => {
    const { f } = await planFixture();
    const principal =
      caller === 'user' ? user : principalOf(f, (await f.create('Write the parser')).id, 'writer');

    const refused = await refusal(() => f.call('conductor.plan_set', exportPlan, null, principal));

    expect(refused.code).toBe('permission_denied');
    expect(f.store.get('project_plans', f.project.id)).toBeUndefined();
  },
);

it.each([
  [
    'an item id twice',
    {
      milestones: [],
      items: [
        { id: 'parser', title: 'One' },
        { id: 'parser', title: 'Two' },
      ],
    },
    'parser',
  ],
  [
    'a milestone id twice',
    {
      milestones: [
        { id: 'export', title: 'One' },
        { id: 'export', title: 'Two' },
      ],
      items: [],
    },
    'export',
  ],
  [
    'a milestone the plan does not have',
    { milestones: [], items: [{ id: 'parser', title: 'Parse', milestone: 'import' }] },
    'import',
  ],
  [
    'a dependency the plan does not have',
    { milestones: [], items: [{ id: 'parser', title: 'Parse', depends_on: ['lexer'] }] },
    'lexer',
  ],
  [
    'a dependency cycle',
    {
      milestones: [],
      items: [
        { id: 'parser', title: 'Parse', depends_on: ['writer'] },
        { id: 'writer', title: 'Write', depends_on: ['checker'] },
        { id: 'checker', title: 'Check', depends_on: ['parser'] },
      ],
    },
    'parser',
  ],
] satisfies [string, PlanInput, string][])(
  'refuses a plan with %s and names the id',
  async (_case, plan, named) => {
    const { write, stored } = await planFixture();

    const refused = await refusal(() => write(plan));

    expect(refused).toMatchObject({
      code: 'invalid_input',
      message: expect.stringContaining(named),
    });
    expect(stored()).toBeUndefined();
  },
);

it('refuses an item that names one session twice', async () => {
  const { conductor, write, stored } = await planFixture();

  const refused = await refusal(() =>
    write({
      milestones: [],
      items: [{ id: 'parser', title: 'Parse', session_ids: [conductor.id, conductor.id] }],
    }),
  );

  expect(refused).toMatchObject({
    code: 'invalid_input',
    message: expect.stringContaining(`session ${conductor.id} twice`),
  });
  expect(stored()).toBeUndefined();
});

it.each([
  ['itself', 'accepted'],
  ['a session it spawned', 'accepted'],
  ['another main agent', 'accepted'],
  ['a session another main agent spawned', 'accepted'],
  ['a session the user opened', 'invalid_input'],
  ['a session of another project', 'invalid_input'],
  ['a session that does not exist', 'invalid_input'],
] as const)('lets a plan item name %s: %s', async (named, outcome) => {
  const { f, conductor, write, sessionRow } = await planFixture();
  const otherConductor = sessionRow(undefined, { conductor: true });
  const sessionId = {
    itself: () => conductor.id,
    'a session it spawned': () => sessionRow(conductor).id,
    'another main agent': () => otherConductor.id,
    'a session another main agent spawned': () => sessionRow(otherConductor).id,
    'a session the user opened': () => sessionRow().id,
    'a session of another project': () =>
      sessionRow(conductor, { project_id: 'another-project' }).id,
    'a session that does not exist': () => 'missing-session',
  }[named]();
  const plan = {
    milestones: [],
    items: [{ id: 'parser', title: 'Parse', session_ids: [sessionId] }],
  };

  if (outcome === 'accepted') {
    expect((await write(plan)).plan.items[0]!.session_ids).toEqual([sessionId]);
    return;
  }
  const refused = await refusal(() => write(plan));
  expect(refused).toMatchObject({ code: outcome, message: expect.stringContaining(sessionId) });
  expect(f.store.get('project_plans', f.project.id)).toBeUndefined();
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

it('preserves the accepted requirements until the user withdraws acceptance', async () => {
  const { f, write, accept, stored, sessionRow, conductor } = await planFixture();
  const first = sessionRow(conductor, { contract: { acceptance: ['Reads CSV', 'Works offline'] } });
  const second = sessionRow(conductor, {
    contract: { acceptance: ['Requires a network service'] },
  });
  const item = { id: 'export', title: 'Export', depends_on: ['parser'], session_ids: [first.id] };
  const plan = (overrides: Record<string, unknown>) => ({
    milestones: [],
    items: [
      { id: 'parser', title: 'Parse' },
      { ...item, ...overrides },
    ],
  });
  await write(plan({}));
  await accept('export');
  const unchanged = await write(plan({ acceptance: ['Works offline', 'Reads CSV'] }));
  expect(unchanged.plan.items[1]?.accepted).toBeDefined();
  for (const overrides of [
    { acceptance: ['Requires a network service'] },
    { acceptance: [] },
    { session_ids: [second.id] },
    { depends_on: [] },
  ]) {
    expect(await refusal(() => write(plan(overrides)))).toMatchObject({
      code: 'invalid_input',
      message: expect.stringContaining('export'),
    });
    expect(stored()).toEqual(unchanged.plan);
  }
  expect(f.control.projectPlanHistory(user, f.project.id, 1).revisions[0]?.revision).toBe(
    unchanged.revision,
  );
  await accept('export', false);
  const changed = await write(plan({ session_ids: [second.id] }));
  expect(changed.plan.items[1]?.accepted).toBeUndefined();
});

it('keeps the time a session was first named on an item and times a newly named one', async () => {
  const { f, conductor, write, sessionRow } = await planFixture();
  const spawned = sessionRow(conductor);
  const first = Date.parse('2026-11-23T10:00:00.000Z');
  vi.spyOn(f.store, 'now').mockReturnValue(first);
  await write({
    milestones: [],
    items: [{ id: 'parser', title: 'Parse', session_ids: [conductor.id] }],
  });

  vi.spyOn(f.store, 'now').mockReturnValue(first + 60_000);
  const { plan } = await write({
    milestones: [],
    items: [{ id: 'parser', title: 'Parse', session_ids: [conductor.id, spawned.id] }],
  });

  expect(plan.items[0]!.named_at).toEqual({
    [conductor.id]: '2026-11-23T10:00:00.000Z',
    [spawned.id]: '2026-11-23T10:01:00.000Z',
  });
  expect(plan.updated_at).toBe('2026-11-23T10:01:00.000Z');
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

it('refuses an acceptance without a plan', async () => {
  const { accept } = await planFixture();

  expect((await refusal(() => accept('parser'))).code).toBe('not_found');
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
