import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { DomainError } from '@pantheon/domain';
import { writeUserConfig } from '../../packages/control/dist/user-config.js';
import { FixtureAdapter } from '@pantheon/adapters';
import type {
  AgentEvent,
  AgentEventSink,
  Principal,
  Project,
  Review,
  Session,
  SessionHandle,
  SessionSpec,
  UserTurn,
} from '@pantheon/domain';
import { awaitWorkspaceReady, eventually, settle } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

const BLOCKING_TAIL = 'report_ready is refused until a later review has no open blocking findings.';

/** Holds each turn it is sent until the test emits its events. */
class HeldAdapter extends FixtureAdapter {
  starts: { spec: SessionSpec; emit: AgentEventSink; handle: SessionHandle; turn?: UserTurn }[] =
    [];
  sequence = 1;
  constructor(name: string) {
    super();
    this.name = name;
  }
  override async start(spec: SessionSpec, emit: AgentEventSink) {
    const handle = await super.start(spec, emit);
    this.starts.push({ spec, emit, handle });
    return handle;
  }
  override async send(handle: SessionHandle, turn: UserTurn) {
    this.starts.find((entry) => entry.handle === handle)!.turn = turn;
    return { turn_id: turn.turn_id, status: 'delivered' as const };
  }
  emit(event: Record<string, unknown>, index = 0) {
    const entry = this.starts[index]!;
    entry.emit({
      key: String(++this.sequence),
      provider_sequence: this.sequence,
      turn_id: entry.turn!.turn_id,
      ...event,
    } as AgentEvent);
  }
}

async function conductorFixture() {
  const f = await workbenchFixture({ userConfig: true });
  vi.spyOn(f.store, 'now').mockReturnValue(f.store.now());
  const writer = new HeldAdapter('held-writer');
  f.control.adapters.set(writer.name, writer);
  const conductor = await f.call<Promise<Session>>('session.create', {
    project_id: f.project.id,
    runtime: writer.name,
    input: 'Ship the answer',
    purpose: 'conductor',
  });
  const workspace = await awaitWorkspaceReady(f.control, conductor.workspace_id!);
  await eventually(
    () => writer.starts[0]?.turn !== undefined,
    () => f.control.tick(),
  );
  writeFileSync(path.join(workspace.path, 'answer.txt'), 'reviewed answer\n');
  git(workspace.path, 'commit', '--quiet', '-am', 'Write the answer');
  const reviewer = new HeldAdapter('cross-reviewer');
  f.control.adapters.set(reviewer.name, reviewer);
  const principal: Principal = {
    id: `session:${conductor.id}`,
    role: 'conductor',
    session_id: conductor.id,
    project_id: f.project.id,
    expires_at: f.store.now() + 60000,
  };
  const request = async (input: Record<string, unknown> = {}) =>
    f.call<Promise<{ review_id: string; runtimes: string[] }>>(
      'conductor.review',
      { runtimes: [reviewer.name], ...input },
      null,
      principal,
    );
  const refusal = async (input: Record<string, unknown> = {}) => {
    try {
      await request(input);
    } catch (error) {
      return error as { code?: string; message: string };
    }
    throw new Error('conductor.review was accepted');
  };
  const ready = async () =>
    eventually(
      () => reviewer.starts[0]?.turn !== undefined,
      () => f.control.tick(),
    );
  const settled = async (reviewId: string) =>
    eventually(
      () => f.store.must<Review>('reviews', reviewId).state !== 'running',
      () => f.control.tick(),
    );
  /** The messages Pantheon sent the conductor after its first turn. */
  const messages = () =>
    f
      .turns(conductor.id)
      .filter((turn) => turn.origin === 'notice')
      .map((turn) => turn.input);
  const planRows = () =>
    (f.store.db.prepare('SELECT COUNT(*) AS n FROM board_plans').get() as { n: number }).n;
  /** A session the user opened, with one commit in its worktree. */
  const committedSession = async () => {
    const session = await f.create('Write the docs');
    const sessionWorkspace = await awaitWorkspaceReady(f.control, session.workspace_id!);
    await settle(f, session);
    writeFileSync(path.join(sessionWorkspace.path, 'answer.txt'), 'spawned answer\n');
    git(sessionWorkspace.path, 'commit', '--quiet', '-am', 'Write the spawned answer');
    return { session, workspace: sessionWorkspace };
  };
  return {
    f,
    writer,
    conductor,
    workspace,
    reviewer,
    request,
    refusal,
    ready,
    settled,
    messages,
    planRows,
    committedSession,
  };
}

it("reviews a conductor's committed changes while its own turn runs", async () => {
  const { f, conductor, workspace, reviewer, request, ready } = await conductorFixture();
  expect(f.store.must<Session>('sessions', conductor.id).state).toBe('running');
  const result = await request();
  expect(result).toEqual({ review_id: expect.any(String), runtimes: [reviewer.name] });
  const review = f.store.must<Review>('reviews', result.review_id);
  expect(review).toMatchObject({
    session_id: conductor.id,
    notify_session_id: conductor.id,
    range: {
      from_sha: git(workspace.path, 'rev-parse', 'HEAD~1'),
      to_sha: git(workspace.path, 'rev-parse', 'HEAD'),
    },
  });
  expect(review).not.toHaveProperty('requester');
  await ready();
  expect(reviewer.starts[0]!.spec.role).toBe('reviewer');
  expect(reviewer.starts[0]!.turn!.input).toContain('Ship the answer');
  expect(reviewer.starts[0]!.turn!.input).toContain('reviewed answer');
});

it('gives the reviewer what the conductor was asked for after its first message', async () => {
  const { f, conductor, writer, reviewer, request, ready } = await conductorFixture();
  writer.emit({ kind: 'turn.completed', status: 'completed' });
  await eventually(
    () => f.store.must<Session>('sessions', conductor.id).state === 'open',
    () => f.control.tick(),
  );
  await f.call(
    'session.send',
    { session_id: conductor.id, input: 'Change answer.txt to the reviewed answer' },
    f.store.must<Session>('sessions', conductor.id).revision,
  );
  await request();
  await ready();
  expect(reviewer.starts[0]!.turn!.input).toContain('Change answer.txt to the reviewed answer');
});

it('returns a blocking finding to the conductor once, as a message without a plan', async () => {
  const { f, conductor, reviewer, request, ready, settled, messages, planRows } =
    await conductorFixture();
  const { review_id } = await request();
  await ready();
  reviewer.emit({
    kind: 'tool.started',
    name: 'review.finding',
    tool_call_id: 'finding',
    input: {
      blocking: true,
      location: 'answer.txt:1',
      quote: 'reviewed answer',
      evidence: 'The committed answer has no value',
      impact: 'Readers cannot use it',
      reproduction: 'cat answer.txt',
    },
  });
  reviewer.emit({ kind: 'turn.completed', status: 'completed' });
  await settled(review_id);
  expect(f.store.must<Review>('reviews', review_id).state).toBe('completed');
  await f.control.tick();
  const sent = messages();
  expect(sent).toHaveLength(1);
  expect(sent[0]!.startsWith('[review] [Pantheon]')).toBe(true);
  expect(sent[0]).toContain(review_id);
  expect(sent[0]).toContain('answer.txt:1');
  expect(sent[0]!.trimEnd().endsWith(BLOCKING_TAIL)).toBe(true);
  expect(sent[0]!.split('[Pantheon]')).toHaveLength(2);
  expect(
    f
      .turns(conductor.id)
      .filter((turn) => turn.origin === 'notice')
      .map((turn) => turn.state),
  ).toEqual(['queued']);
  const notice = f.turns(conductor.id).find((turn) => turn.origin === 'notice')!;
  expect(
    f.store.kindEvents(f.project.id, ['turn.queued']).find((e) => e.aggregate_id === notice.id)
      ?.causation_id,
  ).toBe(review_id);
  expect(planRows()).toBe(0);
});

it('returns a blocking finding that went stale before the review ended', async () => {
  const { f, reviewer, request, ready, settled, messages } = await conductorFixture();
  const { review_id } = await request();
  await ready();
  reviewer.emit({
    kind: 'tool.started',
    name: 'review.finding',
    tool_call_id: 'finding',
    input: {
      blocking: true,
      location: 'answer.txt:1',
      quote: 'reviewed answer',
      evidence: 'The committed answer has no value',
      impact: 'Readers cannot use it',
      reproduction: 'cat answer.txt',
    },
  });
  await eventually(
    () => f.store.must<Review>('reviews', review_id).findings.length === 1,
    () => f.control.tick(),
  );
  // The conductor's next commit drops the quoted line while the reviewer still works.
  const row = f.store.must<Review>('reviews', review_id);
  f.store.update<Review>(
    'reviews',
    { ...row, findings: row.findings.map((each) => ({ ...each, status: 'stale' as const })) },
    row.revision,
  );
  reviewer.emit({ kind: 'turn.completed', status: 'completed' });
  await settled(review_id);
  const sent = messages();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain('answer.txt:1');
  expect(sent[0]!.trimEnd().endsWith(BLOCKING_TAIL)).toBe(true);
});

it.each(['pass', 'fail'] as const)(
  'returns the %s verdict and its next action to the conductor',
  async (verdict) => {
    const { f, reviewer, request, ready, settled, messages } = await conductorFixture();
    const { review_id } = await request();
    await ready();
    const review = f.store.must<Review>('reviews', review_id);
    f.call('review.verdict', { verdict, summary: 'Checked answer.txt' }, null, {
      id: `session:${review.session_ids[0]}`,
      role: 'reviewer',
      session_id: review.session_ids[0],
      project_id: f.project.id,
      expires_at: f.store.now() + 60000,
    });
    reviewer.emit({ kind: 'turn.completed', status: 'completed' });
    await settled(review_id);
    const sent = messages();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(`Verdict ${verdict}: Checked answer.txt`);
    expect(sent[0]).not.toContain(BLOCKING_TAIL);
    if (verdict === 'fail') {
      expect(sent[0]).toContain(`Review ${review_id} has a fail verdict from ${reviewer.name}`);
      expect(sent[0]).toContain('call request_review');
    } else {
      expect(sent[0]).not.toContain('report_ready is refused');
    }
  },
);

it('keeps a passing verdict complete when tool events arrive after the reply', async () => {
  const { f, reviewer, request, ready, settled, messages } = await conductorFixture();
  const { review_id } = await request();
  await ready();
  const review = f.store.must<Review>('reviews', review_id);
  reviewer.emit({ kind: 'message.delta', text: 'Pass. Checked answer.txt.' });
  f.call('review.verdict', { verdict: 'pass', summary: 'Checked answer.txt' }, null, {
    id: `session:${review.session_ids[0]}`,
    role: 'reviewer',
    session_id: review.session_ids[0],
    project_id: f.project.id,
    expires_at: f.store.now() + 60000,
  });
  for (const call of ['first', 'second']) {
    reviewer.emit({ kind: 'tool.started', name: 'exec', tool_call_id: call, input: {} });
    reviewer.emit({ kind: 'tool.completed', tool_call_id: call, ok: true });
  }
  reviewer.emit({ kind: 'turn.completed', status: 'completed' });
  await settled(review_id);
  expect(f.store.must<Review>('reviews', review_id)).not.toHaveProperty('incomplete');
  const sent = messages();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain('Verdict pass: Checked answer.txt');
  expect(sent[0]).not.toContain('Incomplete');
});

it.each([
  {
    name: 'start error with a code',
    via: 'start',
    code: 'billing_channel_mismatch',
    message: 'Non-claude.ai token source',
    line: (name: string) =>
      `Reviewer ${name}: failed (billing_channel_mismatch: DomainError: Non-claude.ai token source).`,
  },
  {
    name: 'turn error without a code',
    via: 'turn',
    code: '',
    message: 'API error (status 402 Payment Required): Grok Build usage balance exhausted',
  },
  {
    name: 'runtime code reported with the turn',
    via: 'turn',
    code: 'usage_limit',
    message: 'error_during_execution',
    line: (name: string) => `Reviewer ${name}: failed (usage_limit: error_during_execution).`,
  },
  {
    name: 'delivery error',
    via: 'send',
    code: '',
    message: 'stdin closed',
  },
  {
    name: 'turn error of the last allowed round',
    via: 'turn',
    code: '',
    message: 'Reviewer unavailable',
    lastRound: true,
  },
] as {
  name: string;
  via: 'start' | 'send' | 'turn';
  code: string;
  message: string;
  line?: (name: string) => string;
  lastRound?: boolean;
}[])(
  'reports the $name to the conductor',
  async ({ via, code, message, line: expected, lastRound }) => {
    const { f, reviewer, request, ready, settled, messages } = await conductorFixture();
    const error = message + (expected ? '' : ' more detail'.repeat(40)) + '\nSecond line';
    if (via === 'start')
      vi.spyOn(reviewer, 'start').mockRejectedValueOnce(new DomainError(code, error));
    if (via === 'send') vi.spyOn(reviewer, 'send').mockRejectedValueOnce(new Error(error));
    const { review_id } = await request();
    if (lastRound) {
      const started = f.store.must<Review>('reviews', review_id);
      f.store.update<Review>('reviews', { ...started, round: 3 }, started.revision);
    }
    if (via === 'turn') {
      await ready();
      reviewer.emit({
        kind: 'turn.completed',
        status: 'failed',
        error,
        ...(code ? { error_code: code } : {}),
      });
    }
    await settled(review_id);
    expect(f.store.must<Review>('reviews', review_id).state).toBe('failed');
    const sent = messages();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(`${review_id}: failed`);
    const line = sent[0]!.split('\n').find((line) => line.startsWith('Reviewer '));
    if (expected) expect(line).toBe(expected(reviewer.name));
    else {
      expect(line).toContain(`Reviewer ${reviewer.name}: failed (`);
      expect(line).toContain(message);
      expect(line!.length).toBeLessThanOrEqual(310);
    }
    expect(sent[0]).not.toContain('Second line');
    expect(sent[0]!.split('\n').at(-1)).toMatch(
      lastRound
        ? /review round limit is reached; tell the user/
        : /report_ready is refused until a later review completes/,
    );
  },
);

it('reviews a session the conductor spawned and returns the result to the conductor', async () => {
  const { f, conductor, reviewer, request, ready, settled, messages, committedSession } =
    await conductorFixture();
  const { session, workspace } = await committedSession();
  const row = f.store.must<Session>('sessions', session.id);
  f.store.update<Session>(
    'sessions',
    { ...row, spawned_by: { session_id: conductor.id } },
    row.revision,
  );
  const { review_id } = await request({ session_id: session.id });
  expect(f.store.must<Review>('reviews', review_id)).toMatchObject({
    session_id: session.id,
    notify_session_id: conductor.id,
    range: { to_sha: git(workspace.path, 'rev-parse', 'HEAD') },
  });
  await ready();
  reviewer.emit({ kind: 'turn.completed', status: 'completed' });
  await settled(review_id);
  const sent = messages();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain(session.id);
  expect(sent[0]).toContain('Incomplete:');
  expect(sent[0]!.split('\n').at(-1)).toMatch(
    /report_ready is refused until a later review completes/,
  );
  expect(f.turns(session.id).some((turn) => turn.input.includes(review_id))).toBe(false);
});

it("refuses a session the conductor did not spawn, uncommitted changes and the writer's runtime", async () => {
  const { f, writer, conductor, refusal, committedSession } = await conductorFixture();
  const { session } = await committedSession();
  expect((await refusal({ session_id: session.id })).code).toBe('permission_denied');
  const bare = await f.create('Write nothing');
  await settle(f, bare);
  const row = f.store.must<Session>('sessions', bare.id);
  f.store.update<Session>(
    'sessions',
    { ...row, spawned_by: { session_id: conductor.id } },
    row.revision,
  );
  const empty = await refusal({ session_id: bare.id });
  expect(empty.code).toBe('invalid_state');
  expect(empty.message).toContain('commit');
  expect((await refusal({ runtimes: [writer.name] })).code).toBe('invalid_input');
  expect(f.store.list<Review>('reviews')).toHaveLength(0);
});

it.each([
  { name: 'when the project prefers it as reviewer', prefers: true },
  { name: 'when no other runtime can run', prefers: false },
])('names the writer among the runtimes that can review $name', async ({ prefers }) => {
  const { f, writer, reviewer, refusal } = await conductorFixture();
  f.control.adapters.set('claude', new HeldAdapter('claude'));
  const ctx = f.control['ctx'];
  ctx.runtimeStatus.set('claude', {
    auth: { state: 'logged_out', reason: 'Non-claude.ai token source' },
  });
  if (prefers) {
    const project = f.store.must<Project>('projects', f.project.id);
    f.store.update<Project>(
      'projects',
      {
        ...project,
        session_defaults: {
          ...(project.session_defaults ?? { runtime: writer.name, permission_mode: 'ask' }),
          reviewer: { runtime: writer.name },
        },
      },
      project.revision,
    );
  } else {
    ctx.runtimeStatus.set(reviewer.name, { handshake: false });
    ctx.runtimeStatus.set(f.adapter.name, { installed: false });
  }
  const error = await refusal({ runtimes: ['claude'] });
  expect(error.code).toBe('invalid_input');
  expect(error.message).toMatch(new RegExp(`Can review now: [^.]*\\b${writer.name}\\b`));
});

it.each([
  {
    name: 'signed-out reviewer alongside an available reviewer',
    runtimes: ['claude', 'cross-reviewer'],
    reasons: ['claude: Non-claude.ai token source'],
    available: 'fixture, cross-reviewer',
  },
  {
    name: 'disabled and missing reviewers',
    runtimes: ['grok', 'opencode'],
    reasons: ['grok: disabled', 'opencode: not installed'],
    available: 'fixture, cross-reviewer',
  },
  {
    name: 'an API-key reviewer and a disconnected reviewer',
    runtimes: ['claude', 'cross-reviewer'],
    apiKey: true,
    reviewerStatus: {
      connection: {
        connected: false,
        reason: 'socket closed',
        held_session_count: 0,
        held_session_ids: [],
      },
    },
    reasons: ['claude: API key channel', 'cross-reviewer: socket closed'],
    available: 'fixture',
  },
  {
    name: 'a reviewer whose handshake failed',
    runtimes: ['cross-reviewer'],
    reviewerStatus: { handshake: false },
    reasons: ['cross-reviewer: disconnected'],
    available: 'fixture',
  },
  {
    name: 'a reviewer out of quota',
    runtimes: ['cross-reviewer'],
    reviewerStatus: {
      quota: {
        windows: [{ window: 'five_hour', used_percent: 100, resets_at: Date.now() + 3_600_000 }],
        seen_at: Date.now(),
      },
    },
    reasons: ['cross-reviewer: over quota'],
    available: 'fixture',
  },
  {
    name: 'unsupported and signed-out reviewers when not even the writer can run',
    runtimes: ['cross-reviewer', 'claude'],
    reasons: ['cross-reviewer: unsupported version', 'claude: Non-claude.ai token source'],
    available: null,
  },
] as {
  name: string;
  runtimes: string[];
  reasons: string[];
  available: string | null;
  apiKey?: boolean;
  reviewerStatus?: object;
}[])(
  'refuses $name before creating a review',
  async ({ runtimes, reasons, available, apiKey, reviewerStatus }) => {
    const { f, writer, reviewer, refusal } = await conductorFixture();
    f.control.adapters.set('claude', new HeldAdapter('claude'));
    const ctx = f.control['ctx'];
    ctx.runtimeStatus.set('claude', {
      auth: apiKey
        ? { state: 'unsupported_channel', reason: 'API key channel' }
        : { state: 'logged_out', reason: 'Non-claude.ai token source' },
    });
    if (reviewerStatus) ctx.runtimeStatus.set(reviewer.name, reviewerStatus);
    writeUserConfig(ctx.userConfigDir!, { runtimes: { grok: { enabled: false } } });
    if (!available) {
      ctx.runtimeStatus.set(reviewer.name, { version_ok: false });
      ctx.runtimeStatus.set(f.adapter.name, { installed: false });
      ctx.runtimeStatus.set(writer.name, { version_ok: false });
    }
    const sessions = f.store.list<Session>('sessions').length;
    const error = await refusal({ runtimes });
    expect(error.code).toBe('invalid_input');
    for (const reason of reasons) expect(error.message).toContain(reason);
    if (available) {
      expect(error.message).toContain(`Can review now: ${available}.`);
    } else {
      expect(error.message).toMatch(/none.*tell the user/i);
    }
    expect(error.message).not.toContain(writer.name);
    expect(f.store.list<Review>('reviews')).toHaveLength(0);
    expect(f.store.list<Session>('sessions')).toHaveLength(sessions);
  },
);
