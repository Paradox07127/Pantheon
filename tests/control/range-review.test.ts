import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { FixtureAdapter } from '@pantheon/adapters';
import type {
  AgentEvent,
  AgentEventSink,
  Principal,
  Review,
  SessionHandle,
  SessionSpec,
  SessionTurn,
  UserTurn,
} from '@pantheon/domain';
import { eventually, user } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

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
  emit(event: Omit<AgentEvent, 'key' | 'provider_sequence' | 'turn_id'>) {
    const session = this.starts.at(-1)!;
    session.emit({
      key: String(++this.sequence),
      provider_sequence: this.sequence,
      turn_id: session.turn!.turn_id,
      ...event,
    } as AgentEvent);
  }
  finding(location: string, quote: string) {
    this.emit({
      kind: 'tool.started',
      name: 'review.finding',
      tool_call_id: `finding-${this.sequence}`,
      input: {
        blocking: true,
        location,
        quote,
        evidence: 'It is wrong',
        impact: 'It breaks',
        reproduction: 'Run the module and read the value',
      },
    } as AgentEvent);
  }
}

/** A project whose feature branch adds src/a.ts, while main moved on after the fork. */
async function rangeFixture() {
  const w = await workbenchFixture();
  const reviewer = new ReviewerAdapter('range-reviewer');
  w.control.adapters.set(reviewer.name, reviewer);
  git(w.source, 'checkout', '--quiet', '-b', 'feature');
  mkdirSync(path.join(w.source, 'src'));
  writeFileSync(
    path.join(w.source, 'src/a.ts'),
    'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n',
  );
  git(w.source, 'add', '.');
  git(w.source, 'commit', '--quiet', '-m', 'Add the a module');
  git(w.source, 'checkout', '--quiet', 'main');
  writeFileSync(path.join(w.source, 'answer.txt'), 'base side change\n');
  git(w.source, 'commit', '--quiet', '-am', 'Move main on');
  const request = (input: Record<string, unknown> = {}, principal: Principal = user) =>
    (async () =>
      w.call<Promise<Review>>(
        'review.range',
        { root: w.source, base: 'main', head: 'feature', runtimes: [reviewer.name], ...input },
        null,
        principal,
      ))();
  const started = async (input: Record<string, unknown> = {}) => {
    const review = await request(input);
    await eventually(
      () => reviewer.starts[0]?.turn !== undefined,
      () => w.control.tick(),
    );
    return review;
  };
  const row = (id: string) => w.store.must<Review>('reviews', id);
  return { w, reviewer, request, started, row };
}

it('reviews the range from the merge base of base and head without a session or a requester', async () => {
  const { w, reviewer, started, row } = await rangeFixture();
  const review = await started();
  const stored = row(review.id);
  expect(stored.range).toEqual({
    source: w.source,
    from_sha: git(w.source, 'merge-base', 'main', 'feature'),
    to_sha: git(w.source, 'rev-parse', 'feature'),
  });
  expect(stored.refs).toEqual({ base: 'main', head: 'feature' });
  expect(stored).not.toHaveProperty('session_id');
  expect(stored).not.toHaveProperty('requester');
  const { spec, turn } = reviewer.starts[0]!;
  const diff = readFileSync(path.join(spec.cwd, 'changes.diff'), 'utf8');
  expect(diff).toContain('+export const c = 3;');
  expect(diff).not.toContain('base side change');
  expect(turn!.input).toContain('Add the a module');
  expect(turn!.input).toContain('path:line');
  expect(turn!.input).not.toContain('base side change');
});

it('reads a settled range review with its verdict and findings and tells no lead', async () => {
  const { w, reviewer, started, row } = await rangeFixture();
  const review = await started();
  const sessionId = review.session_ids[0]!;
  reviewer.finding('src/a.ts:1', 'export const a = 1;');
  await eventually(() => row(review.id).findings.length === 1);
  w.call('review.verdict', { verdict: 'fail', summary: 'Checked src/a.ts' }, null, {
    id: `session:${sessionId}`,
    role: 'reviewer',
    session_id: sessionId,
    project_id: w.project.id,
    expires_at: Date.now() + 60000,
  });
  reviewer.emit({ kind: 'turn.completed', status: 'completed' } as AgentEvent);
  await eventually(
    () => row(review.id).state === 'completed',
    () => w.control.tick(),
  );

  const read = w.control.reviewRead(user, review.id);
  expect(read).toMatchObject({
    id: review.id,
    state: 'completed',
    refs: { base: 'main', head: 'feature' },
    verdicts: [expect.objectContaining({ verdict: 'fail', summary: 'Checked src/a.ts' })],
    findings: [expect.objectContaining({ location: 'src/a.ts:1', blocking: true })],
  });
  expect(read).toHaveProperty('started_at');
  expect(read).toHaveProperty('ended_at');
  expect(read).toHaveProperty('executions');
  expect(w.store.kindEvents(w.project.id, ['lead.note_added'])).toEqual([]);
  const reviewerSessions = new Set(review.session_ids);
  expect(
    w.store
      .list<SessionTurn>('session_turns')
      .filter((turn) => !reviewerSessions.has(turn.session_id)),
  ).toEqual([]);
  expect(() => w.control.reviewRead(user, 'no-such-review')).toThrow(
    expect.objectContaining({ code: 'not_found' }),
  );
});

const usageLimitHit = {
  kind: 'turn.completed',
  status: 'failed',
  error: 'Usage limit reached',
  error_code: 'usage_limit',
} as AgentEvent;
const turnCompleted = { kind: 'turn.completed', status: 'completed' } as AgentEvent;

function addReviewer(w: Awaited<ReturnType<typeof workbenchFixture>>, name: string) {
  const reviewer = new ReviewerAdapter(name);
  w.control.adapters.set(name, reviewer);
  return reviewer;
}

const pass = (w: Awaited<ReturnType<typeof workbenchFixture>>, sessionId: string) =>
  w.call('review.verdict', { verdict: 'pass', summary: 'Checked src/a.ts' }, null, {
    id: `session:${sessionId}`,
    role: 'reviewer',
    session_id: sessionId,
    project_id: w.project.id,
    expires_at: Date.now() + 60000,
  });

it('hands a reviewer that hit its usage limit over to the next fallback runtime not yet reviewing', async () => {
  const { w, reviewer, started, row } = await rangeFixture();
  const spare = addReviewer(w, 'spare-reviewer');
  addReviewer(w, 'last-reviewer');
  const review = await started({ fallback: [reviewer.name, spare.name, 'last-reviewer'] });
  reviewer.emit(usageLimitHit);
  await eventually(
    () => spare.starts[0]?.turn !== undefined,
    () => w.control.tick(),
  );
  const replacing = row(review.id);
  expect(replacing).toMatchObject({
    state: 'running',
    runtimes: [reviewer.name, spare.name],
    replacements: [
      {
        runtime: reviewer.name,
        session_id: review.session_ids[0],
        by: spare.name,
        reason: 'usage_limit',
      },
    ],
  });
  expect(replacing.session_ids).toHaveLength(2);
  const { spec, turn } = spare.starts[0]!;
  expect(readFileSync(path.join(spec.cwd, 'changes.diff'), 'utf8')).toContain(
    '+export const c = 3;',
  );
  expect(turn!.input).toBe(reviewer.starts[0]!.turn!.input);
  pass(w, replacing.session_ids[1]!);
  spare.emit(turnCompleted);
  await eventually(
    () => row(review.id).state !== 'running',
    () => w.control.tick(),
  );
  expect(row(review.id).state).toBe('completed');
  expect(row(review.id)).not.toHaveProperty('incomplete');
});
