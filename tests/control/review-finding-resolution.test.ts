import { expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FixtureAdapter } from '@pantheon/adapters';
import { startDaemon } from '@pantheon/daemon';
import { command } from '@pantheon/protocol';
import type {
  AgentEvent,
  AgentEventSink,
  Principal,
  Project,
  Review,
  Session,
  SessionHandle,
  SessionSpec,
  SessionTurn,
  UserTurn,
} from '@pantheon/domain';
import { awaitWorkspaceReady, eventually, user } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

const content = "return title.toLowerCase().replace(/[^a-z0-9]+/g, '-');\n";
const finding = {
  blocking: false,
  location: 'src/slug.js:6',
  quote: content.trim(),
  evidence: 'Surrounding whitespace produces leading and trailing dashes',
  impact: 'The generated URL has unwanted dashes',
};

class ReviewerAdapter extends FixtureAdapter {
  starts: { spec: SessionSpec; emit: AgentEventSink; handle: SessionHandle; turn?: UserTurn }[] =
    [];
  sequence = 0;
  constructor(name: string) {
    super();
    this.name = name;
  }
  override async start(spec: SessionSpec, emit: AgentEventSink) {
    const handle = {
      platform_session_id: spec.platform_session_id,
      native_session_id: `native-${spec.platform_session_id}`,
      adapter_version: '1',
      device_id: 'local',
    };
    this.starts.push({ spec, emit, handle });
    return handle;
  }
  override async send(handle: SessionHandle, turn: UserTurn) {
    this.starts.find((s) => s.handle === handle)!.turn = turn;
    return { turn_id: turn.turn_id, status: 'delivered' as const };
  }
  finding(input: unknown) {
    const session = this.starts.at(-1)!;
    ++this.sequence;
    session.emit({
      key: String(this.sequence),
      provider_sequence: this.sequence,
      turn_id: session.turn!.turn_id,
      kind: 'tool.started',
      name: 'review.finding',
      tool_call_id: `finding-${this.sequence}`,
      input,
    } as AgentEvent);
  }
  override async cancel(_handle: SessionHandle, deadline: number) {
    return {
      stopped: true,
      deadline,
      finished_at: new Date().toISOString(),
      evidence: { method: 'none' as const, members: [] },
    };
  }
}

/** A workbench session that committed src/slug.js, with two reviewer runtimes ready to review it. */
async function sessionReviewFixture() {
  const w = await workbenchFixture();
  const reviewers = [new ReviewerAdapter('reviewer-one'), new ReviewerAdapter('reviewer-two')];
  for (const adapter of reviewers) w.control.adapters.set(adapter.name, adapter);
  const session = await w.create();
  const workspace = await awaitWorkspaceReady(w.control, session.workspace_id!);
  await eventually(
    () =>
      w.turns(session.id)[0]!.state === 'completed' &&
      w.store.must<Session>('sessions', session.id).state === 'open',
    () => w.control.tick(),
  );
  mkdirSync(path.join(workspace.path, 'src'));
  writeFileSync(path.join(workspace.path, 'src/slug.js'), content);
  git(workspace.path, 'add', '.');
  git(workspace.path, 'commit', '--quiet', '-m', 'Add slugify');
  const request = async (runtimes = reviewers.map((a) => a.name)) => {
    const review = await w.call<Review>('review.request', { session_id: session.id, runtimes });
    await eventually(
      () => reviewers.every((adapter) => adapter.starts[0]?.turn !== undefined),
      () => w.control.tick(),
    );
    return review;
  };
  const row = (review: Review) => w.store.must<Review>('reviews', review.id);
  const resolve = (
    review: Review,
    findingId: string,
    outcome: 'fixed' | 'intentional' | 'not_worth_it' | 'wrong',
    extra: { note?: string } = {},
    principal: Principal = user,
    revision = row(review).revision,
  ) =>
    w.call<Review>(
      'review.finding.resolve',
      { review_id: review.id, finding_id: findingId, outcome, ...extra },
      revision,
      principal,
    );
  /** Commits the reviewed file with new text, unless it is undefined, then has the writer run a turn. */
  const writerTurn = async (text?: string) => {
    if (text !== undefined) {
      writeFileSync(path.join(workspace.path, 'src/slug.js'), text);
      git(workspace.path, 'commit', '--quiet', '-am', 'Change slugify');
    }
    const turn = w.call<SessionTurn>(
      'session.send',
      { session_id: session.id, input: 'Check the slug again' },
      w.store.must<Session>('sessions', session.id).revision,
    );
    await eventually(
      () => w.store.must<SessionTurn>('session_turns', turn.id).state === 'completed',
      () => w.control.tick(),
    );
  };
  return { ...w, reviewers, request, row, resolve, workspace, writerTurn };
}

it('records a fixed or wrong outcome on open session review findings and emits review.finding_resolved', async () => {
  const f = await sessionReviewFixture();
  const review = await f.request();
  f.reviewers[0]!.finding(finding);
  f.reviewers[1]!.finding({ ...finding, location: 'src/slug.js:7' });
  const [first, second] = f.row(review).findings;
  expect([first!.status, second!.status]).toEqual(['open', 'open']);
  const before = f.store.now();
  const fixed = f.resolve(review, first!.id, 'fixed', { note: 'Fixed by trimming first' });
  const after = f.store.now();
  expect(fixed.revision).toBe(f.row(review).revision);
  const resolution = f.row(review).findings[0]!.resolution!;
  expect(resolution).toEqual({
    outcome: 'fixed',
    note: 'Fixed by trimming first',
    resolved_at: expect.any(Number),
    resolved_by: user.id,
  });
  expect(resolution.resolved_at).toBeGreaterThanOrEqual(before);
  expect(resolution.resolved_at).toBeLessThanOrEqual(after);
  expect(f.row(review).findings[1]!.resolution).toBeUndefined();
  f.resolve(review, second!.id, 'wrong');
  expect(f.row(review).findings[1]!.resolution).toEqual({
    outcome: 'wrong',
    resolved_at: expect.any(Number),
    resolved_by: user.id,
  });
  expect(
    f.store
      .events()
      .filter((e) => e.kind === 'review.finding_resolved')
      .map((e) => ({ aggregate: e.aggregate_id, payload: e.payload })),
  ).toEqual([
    { aggregate: review.id, payload: { finding_id: first!.id, outcome: 'fixed' } },
    { aggregate: review.id, payload: { finding_id: second!.id, outcome: 'wrong' } },
  ]);
});

it('refuses session review finding resolution from a principal other than the user', async () => {
  const f = await sessionReviewFixture();
  const review = await f.request();
  f.reviewers[0]!.finding(finding);
  const open = f.row(review).findings[0]!;
  const planner: Principal = {
    id: 'finding-resolver',
    role: 'planner',
    project_id: f.project.id,
  };
  expect(() => f.resolve(review, open.id, 'fixed', {}, planner)).toThrow(
    expect.objectContaining({ code: 'permission_denied' }),
  );
  expect(f.row(review).findings[0]!.resolution).toBeUndefined();
});

const zero = {
  reviews: 1,
  reviews_without_findings: 0,
  findings: 0,
  fixed: 0,
  intentional: 0,
  not_worth_it: 0,
  wrong: 0,
  unresolved: 0,
  invalid: 0,
};

it('serves review metrics at the project.review.metrics query', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'review-metrics-'));
  const work = path.join(root, 'project');
  mkdirSync(work);
  const daemon = await startDaemon({
    directory: path.join(root, 'state'),
    adapters: [],
    intervalMs: 60000,
  });
  try {
    const project = (await daemon.control.execute(
      user,
      command(user.id, 'project.open', { name: 'Metrics query', roots: [work] }, null),
    )) as Project;
    daemon.store.insert<Review>('reviews', {
      id: 'query-review',
      revision: 1,
      project_id: project.id,
      round: 1,
      runtimes: ['reviewer-one'],
      state: 'completed',
      session_ids: [],
      findings: [
        {
          id: 'query-finding',
          review_id: 'query-review',
          runtime: 'reviewer-one',
          round: 1,
          ...finding,
          status: 'open',
          blocking: false,
        },
      ],
    });
    const response = await fetch(
      `${daemon.url}/v1/project.review.metrics?project_id=${project.id}`,
      { headers: { Authorization: `Bearer ${daemon.token}` } },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      { ...zero, runtime: 'reviewer-one', findings: 1, unresolved: 1 },
    ]);
  } finally {
    await daemon.close();
    rmSync(root, { recursive: true, force: true });
  }
});
