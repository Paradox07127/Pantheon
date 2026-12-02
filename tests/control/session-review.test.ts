import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { FixtureAdapter } from '@pantheon/adapters';
import type {
  AgentEvent,
  AgentEventSink,
  Review,
  Session,
  SessionHandle,
  SessionSpec,
  UserTurn,
} from '@pantheon/domain';
import { awaitWorkspaceReady, eventually, user } from '../helpers.js';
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
}

it('reviews a workbench session from its diff and lists the findings for that session', async () => {
  const w = await workbenchFixture();
  const reviewer = new ReviewerAdapter('session-reviewer');
  w.control.adapters.set(reviewer.name, reviewer);
  const session = await w.create();
  const workspace = await awaitWorkspaceReady(w.control, session.workspace_id!);
  await eventually(
    () =>
      w.turns(session.id)[0]!.state === 'completed' &&
      w.store.must<Session>('sessions', session.id).state === 'open',
    () => w.control.tick(),
  );
  writeFileSync(path.join(workspace.path, 'answer.txt'), 'reviewed answer\n');
  git(workspace.path, 'commit', '--quiet', '-am', 'Update the answer');

  const review = await w.call<Review & { review_id: string }>('review.request', {
    session_id: session.id,
    runtimes: [reviewer.name],
  });
  expect(review).toMatchObject({
    session_id: session.id,
    state: 'running',
    runtimes: [reviewer.name],
  });
  expect(review.input_hash).toMatch(/^[a-f0-9]{64}$/);

  await eventually(
    () => reviewer.starts[0]?.turn !== undefined,
    () => w.control.tick(),
  );
  const { spec, turn } = reviewer.starts[0]!;
  expect(spec.role).toBe('reviewer');
  expect(turn!.input).toContain(session.title);
  expect(turn!.input).toContain('Rename the answer file and explain why');
  expect(turn!.input).toContain('+reviewed answer');

  reviewer.emit({
    kind: 'tool.started',
    name: 'review.finding',
    tool_call_id: 'finding-1',
    input: {
      blocking: false,
      location: 'answer.txt:1',
      quote: 'reviewed answer',
      evidence: 'The file no longer says base',
      impact: 'Readers lose the base answer',
    },
  } as AgentEvent);
  reviewer.emit({ kind: 'turn.completed', status: 'completed' } as AgentEvent);
  await eventually(
    () => w.store.must<Review>('reviews', review.id).state === 'completed',
    () => w.control.tick(),
  );

  const listed = w.control.sessionReviews(user, session.id);
  expect(listed).toHaveLength(1);
  expect(listed[0]).toMatchObject({ id: review.id, session_id: session.id, state: 'completed' });
  expect(listed[0]!.findings).toEqual([
    expect.objectContaining({
      runtime: reviewer.name,
      location: 'answer.txt:1',
      quote: 'reviewed answer',
      status: 'open',
    }),
  ]);
});

it('keeps the review folders another project left on disk out of a reviewer session', async () => {
  const w = await workbenchFixture();
  const reviewer = new ReviewerAdapter('session-reviewer');
  w.control.adapters.set(reviewer.name, reviewer);
  const elsewhere = path.join(w.root, 'managed', 'removed-project', 'reviews', 'old-review');
  mkdirSync(elsewhere, { recursive: true });
  const session = await w.create();
  const workspace = await awaitWorkspaceReady(w.control, session.workspace_id!);
  await eventually(
    () =>
      w.turns(session.id)[0]!.state === 'completed' &&
      w.store.must<Session>('sessions', session.id).state === 'open',
    () => w.control.tick(),
  );
  writeFileSync(path.join(workspace.path, 'answer.txt'), 'reviewed answer\n');
  git(workspace.path, 'commit', '--quiet', '-am', 'Update the answer');

  await w.call('review.request', { session_id: session.id, runtimes: [reviewer.name] });
  await eventually(
    () => reviewer.starts[0] !== undefined,
    () => w.control.tick(),
  );
  expect(reviewer.starts[0]!.spec.sandbox?.protected_entries).toContainEqual({
    path: realpathSync(elsewhere),
    deny: 'read_write',
  });
});

it('leaves the directories behind a reviews symlink alone when removing orphans at startup', async () => {
  const w = await workbenchFixture();
  const project = path.join(w.root, 'managed', w.project.id),
    kept = path.join(project, 'elsewhere', 'kept');
  mkdirSync(kept, { recursive: true });
  symlinkSync(path.join(project, 'elsewhere'), path.join(project, 'reviews'));
  await w.control.recover();
  expect(existsSync(kept)).toBe(true);
  expect(w.store.events().some((event) => event.kind === 'review.orphans_removed')).toBe(false);
});
