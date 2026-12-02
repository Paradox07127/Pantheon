import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FixtureAdapter } from '@pantheon/adapters';
import type {
  AgentEventSink,
  CancelReceipt,
  DeliveryReceipt,
  HarnessAdapter,
  Session,
  SessionHandle,
  SessionSpec,
  SessionTurn,
  UserTurn,
  Workspace,
} from '@pantheon/domain';
import { eventually, fixture } from '../helpers.js';
import { git } from './workbench-fixture.js';

/** Worktree sessions branch from a commit of the project root. */
function commitProjectRoot(root: string) {
  git(root, 'init', '--quiet', '--initial-branch=main');
  writeFileSync(path.join(root, 'README.md'), 'fixture\n');
  git(root, 'add', '.');
  git(root, 'commit', '--quiet', '-m', 'Initial files');
}

async function steeringFixture(support = false) {
  let sink: AgentEventSink,
    active: UserTurn | undefined,
    sequence = 0;
  const complete = (status: 'completed' | 'failed' | 'interrupted' = 'completed') => {
    if (!active) return;
    const turn = active;
    active = undefined;
    sink({
      key: String(++sequence),
      provider_sequence: sequence,
      kind: 'turn.completed',
      turn_id: turn.turn_id,
      status,
    });
  };
  const start = vi.fn(async (spec: SessionSpec, emit: AgentEventSink): Promise<SessionHandle> => {
    sink = emit;
    sink({
      key: String(++sequence),
      provider_sequence: sequence,
      kind: 'session.started',
      native_session_id: 'steering-session',
    });
    return {
      platform_session_id: spec.platform_session_id,
      native_session_id: 'steering-session',
      adapter_version: '1',
      device_id: 'local',
    };
  });
  const send = vi.fn(async (_handle: SessionHandle, turn: UserTurn): Promise<DeliveryReceipt> => {
    expect(active, 'only one input executes at a time').toBeUndefined();
    active = turn;
    return { turn_id: turn.turn_id, status: 'delivered' };
  });
  const steer = vi.fn(async (_handle: SessionHandle, turn: UserTurn): Promise<DeliveryReceipt> => {
    expect(active, 'steering requires an executing turn').toBeDefined();
    return { turn_id: turn.turn_id, status: 'delivered' };
  });
  const stop = async (_handle: SessionHandle, deadline: number): Promise<CancelReceipt> => {
    complete('interrupted');
    return {
      stopped: true,
      deadline,
      finished_at: new Date().toISOString(),
      evidence: { method: 'none', members: [] },
    };
  };
  const close = vi.fn(stop),
    cancel = vi.fn(stop);
  const adapter: HarnessAdapter = {
    name: 'fixture',
    report: new FixtureAdapter().report,
    async probe() {
      return this.report;
    },
    start,
    resume: (spec, _nativeId, emit) => start(spec, emit),
    async inspect(handle) {
      return {
        state: active ? 'running' : 'idle',
        native_session_id: handle.native_session_id,
        observed_at: new Date().toISOString(),
      };
    },
    send,
    steer: support ? steer : undefined,
    async answerPermission() {
      return { ok: false };
    },
    close,
    cancel,
  };
  const f = await fixture({ adapter, managedWorkspaces: true });
  commitProjectRoot(f.projectRoot);
  /** Creates a session with its first send and prepares the worktree without starting that turn. */
  const open = async (text = 'send', purpose?: 'project_setup') => {
    const session = await f.call<Session>('session.create', {
      project_id: f.project.id,
      runtime: adapter.name,
      input: text,
      ...(purpose ? { purpose } : {}),
    });
    await f.control.tick();
    await eventually(
      () =>
        f.store.must<Workspace>('workspaces', session.workspace_id!).provisioning?.state ===
        'ready',
    );
    return { session, first: f.store.list<SessionTurn>('session_turns')[0]! };
  };
  const input = (session: Session, kind: 'send' | 'steer', text: string = kind) =>
    f.call<SessionTurn>(
      `session.${kind}`,
      { session_id: session.id, input: text },
      f.store.must<Session>('sessions', session.id).revision,
    );
  const row = (turn: SessionTurn) => f.store.must<SessionTurn>('session_turns', turn.id);
  const deliveries = (turn: SessionTurn) =>
    f.store
      .events()
      .filter((event) => event.kind === 'session.turn.delivery' && event.aggregate_id === turn.id)
      .map((event) => event.payload);
  return {
    f,
    adapter,
    start,
    send,
    steer,
    close,
    cancel,
    complete,
    open,
    input,
    row,
    deliveries,
  };
}

describe('session input delivery', () => {
  it('injects steering with the receipt row id and completes its execution with delivery', async () => {
    const s = await steeringFixture(true);
    try {
      const { session, first } = await s.open();
      expect(first).toMatchObject({ kind: 'send', delivery: 'pending', state: 'queued' });
      await s.f.control.tick();
      const steer = s.input(session, 'steer');
      expect(steer).toMatchObject({ kind: 'steer', delivery: 'pending', state: 'queued' });
      await s.f.control.tick();
      expect(s.steer).toHaveBeenCalledWith(s.send.mock.calls[0]![0], {
        turn_id: steer.id,
        input: steer.input,
      });
      expect(s.row(steer)).toMatchObject({ delivery: 'delivered', state: 'completed' });
      expect(s.row(first)).toMatchObject({ delivery: 'delivered', state: 'running' });
      expect(s.send).toHaveBeenCalledTimes(1);
      expect(s.deliveries(steer)).toEqual([{ delivery: 'pending' }, { delivery: 'delivered' }]);
      s.complete();
      await eventually(() => s.row(first).state === 'completed');
      await s.f.control.tick();
      expect(s.deliveries(first)).toEqual([{ delivery: 'pending' }, { delivery: 'delivered' }]);
      expect(s.deliveries(steer)).toHaveLength(2);
    } finally {
      await s.f.close();
    }
  });

  it('queues steering without support and sends it on the same live session after completion', async () => {
    const s = await steeringFixture();
    try {
      const { session, first } = await s.open();
      await s.f.control.tick();
      const steer = s.input(session, 'steer');
      await s.f.control.tick();
      await s.f.control.tick();
      expect(s.row(steer)).toMatchObject({ delivery: 'queued', state: 'queued' });
      expect(s.send).toHaveBeenCalledTimes(1);
      expect(s.deliveries(steer)).toEqual([{ delivery: 'pending' }, { delivery: 'queued' }]);
      s.complete();
      await eventually(() => s.row(steer).delivery === 'delivered');
      expect(s.row(first).state).toBe('completed');
      expect(s.row(steer).state).toBe('running');
      expect(s.start).toHaveBeenCalledTimes(1);
      expect(s.send.mock.calls[1]).toEqual([
        s.send.mock.calls[0]![0],
        { turn_id: steer.id, input: steer.input },
      ]);
      expect(s.close).not.toHaveBeenCalled();
      s.complete();
      await eventually(() => s.row(steer).state === 'completed');
      expect(s.row(steer).state).toBe('completed');
      expect(s.deliveries(steer)).toEqual([
        { delivery: 'pending' },
        { delivery: 'queued' },
        { delivery: 'delivered' },
      ]);
    } finally {
      await s.f.close();
    }
  });
});
