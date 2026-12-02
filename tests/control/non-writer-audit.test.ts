import { mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { AgentEventSink, Review, Session, SessionSpec, SessionTurn } from '@pantheon/domain';
import { eventually, user } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

async function auditingSession(
  kind: 'plan' | 'text' | 'review' | 'writer' = 'plan',
  waived = false,
  runtime = 'fixture',
) {
  const f = await workbenchFixture();
  if (runtime !== 'fixture') f.control.adapters.set(runtime, f.adapter);
  if (waived) {
    const userConfigDir = mkdtempSync(path.join(f.root, 'config-'));
    writeFileSync(
      path.join(userConfigDir, 'config.json'),
      JSON.stringify({ version: 1, runtimes: { fixture: { unverified_isolation: true } } }),
    );
    Object.assign(f.control['ctx'], { userConfigDir });
  }
  let parent: Session | undefined;
  if (kind === 'review') {
    parent = await f.create();
    await eventually(
      () => f.turns(parent!.id)[0]?.state === 'completed',
      () => f.control.tick(),
    );
    const cwd = f.start.mock.calls[0]![0].cwd;
    writeFileSync(path.join(cwd, 'answer.txt'), 'a change to review\n');
    git(cwd, 'commit', '--quiet', '-am', 'Update the answer');
  }
  let spec!: SessionSpec,
    emit!: AgentEventSink,
    turnId = '',
    sequence = 0;
  f.start.mockImplementation(async (input, sink) => {
    spec = input;
    emit = sink;
    return {
      platform_session_id: input.platform_session_id,
      native_session_id: `native-${input.platform_session_id}`,
      adapter_version: '1',
      device_id: 'local',
    };
  });
  vi.spyOn(f.adapter, 'send').mockImplementation(async (_handle, turn) => {
    turnId = turn.turn_id;
    return { turn_id: turn.turn_id, status: 'delivered' };
  });
  const stopped = async (_handle: unknown, deadline: number) => ({
    stopped: true,
    deadline,
    finished_at: new Date().toISOString(),
    evidence: { method: 'none' as const, members: [] },
  });
  vi.spyOn(f.adapter, 'close').mockImplementation(stopped);
  vi.spyOn(f.adapter, 'cancel').mockImplementation(stopped);
  let session: Session;
  if (kind === 'review') {
    f.control.adapters.set('fixture-reviewer', f.adapter);
    const review = await f.call<Review>('review.request', {
      session_id: parent!.id,
      runtimes: ['fixture-reviewer'],
    });
    session = f.store.must<Session>('sessions', review.session_ids[0]!);
  } else if (kind === 'text') {
    session = f.store.insert<Session>('sessions', {
      id: 'conversation',
      revision: 1,
      project_id: f.project.id,
      runtime: 'fixture',
      state: 'running',
      turn_count: 1,
    });
    const turn = f.store.insert<SessionTurn>('session_turns', {
      id: 'conversation-turn',
      revision: 1,
      session_id: session.id,
      project_id: f.project.id,
      model: null,
      input: 'Explain the code',
      kind: 'send',
      delivery: 'pending',
      state: 'queued',
    });
    f.store.enqueue('session.turn', { turn_id: turn.id });
  } else {
    session = await f.call<Session>('session.create', {
      project_id: f.project.id,
      runtime,
      input: 'Plan the change',
      permission_mode: kind === 'plan' ? 'plan' : 'ask',
    });
  }
  await eventually(
    () => turnId !== '',
    () => f.control.tick(),
  );
  const events = () =>
    f.store
      .events()
      .filter(
        (event) => event.aggregate_id === session.id && event.kind === 'session.write_detected',
      );
  const alerts = (reason = 'non_writer_write_detected') =>
    f.control
      .needsYou(user, f.project.id)
      .items.filter((item) => item.source.id === session.id && String(item.reason) === reason);
  const finish = async (status: 'completed' | 'failed' | 'interrupted' = 'completed') => {
    emit({
      key: String(++sequence),
      provider_sequence: sequence,
      turn_id: turnId,
      kind: 'turn.completed',
      status,
    });
    await eventually(
      () =>
        !['queued', 'running'].includes(f.store.must<SessionTurn>('session_turns', turnId).state),
    );
  };
  const send = async (input: string) => {
    const previous = turnId;
    f.call(
      'session.send',
      { session_id: session.id, input },
      f.store.must<Session>('sessions', session.id).revision,
    );
    await eventually(
      () => turnId !== previous,
      () => f.control.tick(),
    );
  };
  return {
    ...f,
    session,
    spec,
    events,
    alerts,
    finish,
    send,
    audits: () =>
      f.store
        .events()
        .filter(
          (event) => event.aggregate_id === session.id && event.kind === 'session.write_audited',
        ),
    tool: (name: string, input?: unknown) =>
      emit({
        key: String(++sequence),
        provider_sequence: sequence,
        turn_id: turnId,
        kind: 'tool.started',
        tool_call_id: `tool-${sequence}`,
        name,
        input,
      }),
  };
}

it.each(['plan', 'text'] as const)(
  'flags a %s session that silently changes a tracked file',
  async (kind) => {
    const f = await auditingSession(kind);
    const file = path.join(f.spec.cwd, 'answer.txt');
    writeFileSync(file, 'changed without a permission request\n');
    await f.finish();
    expect(f.events()).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({ paths: expect.arrayContaining([file]) }),
      }),
    ]);
    expect(f.alerts()).toEqual([
      expect.objectContaining({ kind: 'session.failed', reason: 'non_writer_write_detected' }),
    ]);
  },
);

it('keeps a reviewer write alert after the artifact directory is removed', async () => {
  const f = await auditingSession('review');
  const file = path.join(f.spec.cwd, 'changes.diff');
  f.tool('Write', { path: file });
  writeFileSync(file, 'a reviewer changed its input\n');
  await f.finish();
  await f.control.tick();
  expect(f.events()).toEqual([
    expect.objectContaining({ payload: expect.objectContaining({ paths: [], tools: ['Write'] }) }),
  ]);
  expect(f.alerts()).toHaveLength(1);
});

it('records a clean audit for reads and ignores untracked files in the cwd', async () => {
  const f = await auditingSession('text');
  f.tool('Read', { path: path.join(f.spec.cwd, 'answer.txt') });
  writeFileSync(path.join(f.spec.cwd, 'untracked.txt'), 'not part of the tracked snapshot');
  await f.finish();
  expect(
    f.store
      .events()
      .filter(
        (event) => event.aggregate_id === f.session.id && event.kind === 'session.write_audited',
      ),
  ).toHaveLength(1);
  expect(f.events()).toEqual([]);
  expect(f.alerts()).toEqual([]);
});

it.each([
  ['calls a write tool on a path outside its worktree', 'tool'],
  ['creates a new file in the source checkout', 'file'],
] as const)('flags a writer without verified isolation that %s', async (_, write) => {
  const f = await auditingSession('writer', true);
  const outside = path.resolve(f.spec.cwd, '../outside.md');
  const created = path.join(f.source, 'created.md');
  if (write === 'tool') f.tool('write', { file_path: '../outside.md' });
  else writeFileSync(created, 'written into the source checkout\n');
  await f.finish();
  expect(f.events()).toEqual([
    expect.objectContaining({
      payload: expect.objectContaining({
        reason: 'outside_worktree_write_detected',
        ...(write === 'tool' ? { outside_paths: [outside] } : { paths: [created] }),
      }),
    }),
  ]);
  expect(f.alerts('outside_worktree_write_detected')).toHaveLength(1);
});
