import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Approval, Session, SessionSpec, SessionTurn, Workspace } from '@pantheon/domain';
import { awaitWorkspaceReady, eventually, user } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

it('creates a worktree session whose first turn starts as a writer once the worktree is ready', async () => {
  const f = await workbenchFixture();
  const session = await f.create();
  expect(session).toMatchObject({ state: 'running', permission_mode: 'ask', turn_count: 1 });
  const workspace = f.store.must<Workspace>('workspaces', session.workspace_id!);
  expect(workspace).toMatchObject({ kind: 'linked_worktree', source: f.source });
  expect(f.turns(session.id)).toMatchObject([{ state: 'queued', delivery: 'pending' }]);
  await f.control.tick();
  expect(f.start).not.toHaveBeenCalled();
  const ready = await awaitWorkspaceReady(f.control, workspace);
  await eventually(
    () => f.start.mock.calls.length > 0,
    () => f.control.tick(),
  );
  const spec = f.start.mock.calls[0]![0] as SessionSpec;
  const { worktreeSandbox } = await import('../../packages/control/dist/protection.js');
  const { writerTempDirectory } = await import('../../packages/control/dist/workspace-removal.js');
  const tempDir = writerTempDirectory(ready.id);
  f.temporaryDirectories.push(tempDir);
  const expected = worktreeSandbox({
    ...f.protectionPaths,
    otherWorkspaces: [],
    sourceRepo: f.source,
    workspacePath: ready.path,
    worktreeId: path.basename(ready.path),
    tempDir,
  });
  expect(spec).toMatchObject({
    role: 'writer',
    cwd: ready.path,
    workspace: { id: ready.id, path: ready.path },
    env: { TMPDIR: tempDir },
    extensions: { mode: 'inherit' },
  });
  expect(spec.control_instructions ?? '').toBe('');
  expect(spec.pantheon_mcp).toBeUndefined();
  expect(spec.sandbox!.writable_roots).toEqual(expected.writable_roots);
  expect(spec.sandbox!.protected_entries).toEqual(
    expect.arrayContaining(expected.protected_entries.map(({ path, deny }) => ({ path, deny }))),
  );
  await eventually(
    () => f.turns(session.id)[0]!.state === 'completed',
    () => f.control.tick(),
  );
});

it('runs a second message after the first turn ends', async () => {
  const f = await workbenchFixture();
  const session = await f.create();
  await awaitWorkspaceReady(f.control, session.workspace_id!);
  await eventually(
    () => f.turns(session.id)[0]!.state === 'completed',
    () => f.control.tick(),
  );
  await eventually(() => f.store.must<Session>('sessions', session.id).state === 'open');
  const current = f.store.must<Session>('sessions', session.id);
  const next = f.call<SessionTurn>(
    'session.send',
    { session_id: session.id, input: 'Now add a test' },
    current.revision,
  );
  await eventually(
    () => f.store.must<SessionTurn>('session_turns', next.id).state === 'completed',
    () => f.control.tick(),
  );
});

it('lists workbench sessions with their state, title and unanswered permission requests', async () => {
  const f = await workbenchFixture({ delay: 400 });
  const input = '  Make the answer file say hello and commit the change with a clear message  ';
  const session = await f.create(input);
  expect(f.list()).toMatchObject([
    {
      id: session.id,
      title: `${input.trim().slice(0, 39)}…`,
      runtime: f.adapter.name,
      model: null,
      permission_mode: 'ask',
      workspace_id: session.workspace_id,
      state: 'starting',
      waiting: 0,
    },
  ]);
  await awaitWorkspaceReady(f.control, session.workspace_id!);
  await eventually(
    () => f.turns(session.id)[0]!.state === 'running',
    () => f.control.tick(),
  );
  expect(f.list()[0]!.state).toBe('running');
  await eventually(
    () => f.store.must<Session>('sessions', session.id).state === 'open',
    () => f.control.tick(),
  );
  expect(f.list()[0]!.state).toBe('idle');
  const approval: Approval = {
    id: 'pending-permission',
    revision: 1,
    project_id: f.project.id,
    kind: 'permission',
    session_id: session.id,
    request_id: 'request-1',
    tool: 'Bash',
    input_hash: 'a'.repeat(64),
    decider: 'user',
    state: 'pending',
    created_at: f.store.now(),
  };
  f.store.insert('approvals', approval);
  expect(f.list()[0]).toMatchObject({ state: 'waiting', waiting: 1 });
});

it('renames a workbench session, trims its title and publishes the new title', async () => {
  const f = await workbenchFixture();
  const session = await f.create();
  const renamed = f.call<Session>(
    'session.rename',
    { session_id: session.id, title: '  新的会话标题  ' },
    session.revision,
    { ...user, project_id: f.project.id },
  );
  expect(renamed).toEqual({
    ...session,
    title: '新的会话标题',
    title_source: 'user',
    revision: session.revision + 1,
  });
  expect(f.store.must<Session>('sessions', session.id)).toEqual(renamed);
  expect(f.list()[0]!.title).toBe('新的会话标题');
  expect(f.store.kindEvents(f.project.id, ['session.renamed'])).toMatchObject([
    {
      aggregate_id: session.id,
      aggregate_revision: renamed.revision,
      payload: { title: renamed.title },
    },
  ]);
});

it('changes the permission mode of a session and of its live native session', async () => {
  const f = await workbenchFixture({ delay: 400 });
  const setPermissionMode = vi.fn(async () => ({ ok: true }));
  Object.assign(f.adapter, { setPermissionMode });
  const session = await f.create();
  await awaitWorkspaceReady(f.control, session.workspace_id!);
  await eventually(
    () => f.turns(session.id)[0]!.state === 'running',
    () => f.control.tick(),
  );
  const current = f.store.must<Session>('sessions', session.id);
  const changed = f.call<Session>(
    'session.setPermissionMode',
    { session_id: session.id, permission_mode: 'auto_edit' },
    current.revision,
  );
  expect(changed.permission_mode).toBe('auto_edit');
  expect(f.store.must<Session>('sessions', session.id).permission_mode).toBe('auto_edit');
  expect(f.list()[0]!.permission_mode).toBe('auto_edit');
  expect(
    f.store
      .events(0, undefined, 10000)
      .filter((event) => event.kind === 'session.permission_mode_changed')
      .map((event) => [event.aggregate_id, event.payload]),
  ).toEqual([[session.id, { permission_mode: 'auto_edit' }]]);
  await eventually(() => setPermissionMode.mock.calls.length > 0);
  expect(setPermissionMode).toHaveBeenCalledWith(
    expect.objectContaining({ platform_session_id: session.id }),
    'auto_edit',
  );
});

const closings: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closings.splice(0)) await close();
  vi.unstubAllEnvs();
});

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

/** Marks the session's newest turn running from now, as when the runtime started it. */
function runLatestTurn(f: Fixture, sessionId: string) {
  const session = f.store.must<Session>('sessions', sessionId);
  f.store.update<Session>('sessions', { ...session, state: 'running' }, session.revision);
  const turn = f.turns(sessionId).at(-1)!;
  const running = f.store.update<SessionTurn>(
    'session_turns',
    { ...turn, state: 'running' },
    turn.revision,
  );
  f.store.event('turn.running', running, f.project.id, {});
  return running;
}

const agentEvent = (f: Fixture, sessionId: string, kind: string, fields: Record<string, unknown>) =>
  f.store.event(`agent.${kind}`, f.store.must<Session>('sessions', sessionId), f.project.id, {
    kind,
    ...fields,
  });

function pendingRequest(f: Fixture, sessionId: string, fields: Partial<Approval>) {
  return f.store.insert<Approval>('approvals', {
    id: `approval-${sessionId}-${fields.tool}`,
    revision: 1,
    project_id: f.project.id,
    kind: 'permission',
    session_id: sessionId,
    request_id: `request-${fields.tool}`,
    input_hash: 'hash',
    decider: 'user',
    state: 'pending',
    created_at: f.store.now(),
    ...fields,
  });
}

it.each<{
  name: string;
  setup: (f: Fixture, sessionId: string) => { run: Record<string, unknown>; kind?: string };
}>([
  {
    name: 'compacting while its compaction has not ended',
    setup: (f, id) => {
      const turn = runLatestTurn(f, id);
      const at = agentEvent(f, id, 'context.compacting', { turn_id: turn.id, trigger: 'auto' });
      return { run: { phase: 'compacting', since: at.created_at } };
    },
  },
  {
    name: 'thinking once its compaction ended',
    setup: (f, id) => {
      const turn = runLatestTurn(f, id);
      agentEvent(f, id, 'context.compacting', { turn_id: turn.id, trigger: 'auto' });
      agentEvent(f, id, 'context.compacted', { turn_id: turn.id, trigger: 'auto' });
      return { run: { phase: 'thinking' } };
    },
  },
  {
    name: 'retrying while nothing followed the retry',
    setup: (f, id) => {
      const turn = runLatestTurn(f, id);
      const at = agentEvent(f, id, 'turn.retrying', {
        turn_id: turn.id,
        attempt: 1,
        reason: 'overloaded',
      });
      return { run: { phase: 'retrying', since: at.created_at } };
    },
  },
  {
    name: 'thinking once text followed the retry',
    setup: (f, id) => {
      const turn = runLatestTurn(f, id);
      agentEvent(f, id, 'turn.retrying', { turn_id: turn.id, attempt: 1, reason: 'network' });
      agentEvent(f, id, 'message.delta', { turn_id: turn.id, text: 'Reading' });
      return { run: { phase: 'thinking' } };
    },
  },
  {
    name: 'waiting on a question',
    setup: (f, id) => {
      runLatestTurn(f, id);
      const ask = pendingRequest(f, id, {
        tool: 'AskUserQuestion',
        questions: [
          { question: 'Which format?', header: 'Format', options: [], multiSelect: false },
        ],
      });
      return {
        run: {
          phase: 'waiting_input',
          since: ask.created_at,
          wait: { reason: 'question', since: ask.created_at },
        },
        kind: 'question',
      };
    },
  },
  {
    name: 'waiting on an approval',
    setup: (f, id) => {
      runLatestTurn(f, id);
      const bash = pendingRequest(f, id, { tool: 'Bash', input_summary: 'command=ls' });
      return {
        run: { phase: 'waiting_approval', wait: { reason: 'approval', since: bash.created_at } },
        kind: 'approval',
      };
    },
  },
  {
    name: 'waiting on a long background task',
    setup: (f, id) => {
      const startedAt = f.store.now() - 30 * 60_000;
      agentEvent(f, id, 'background.changed', {
        tasks: [{ id: 'server', kind: 'shell', description: 'Serve', started_at: startedAt }],
      });
      return { run: { phase: 'idle', wait: { reason: 'long_background', since: startedAt } } };
    },
  },
])('lists a session $name, with waiting_kind matching its wait', async ({ setup }) => {
  const f = await workbenchFixture();
  const session = await f.create();
  await awaitWorkspaceReady(f.control, session.workspace_id!);
  await eventually(
    () =>
      f.turns(session.id)[0]!.state === 'completed' &&
      f.store.must<Session>('sessions', session.id).state === 'open',
    () => f.control.tick(),
  );
  const { run, kind } = setup(f, session.id);
  const listed = f.control.sessionList(user, f.project.id).find((row) => row.id === session.id)!;
  expect(listed.run).toMatchObject(run);
  if (!('wait' in run)) expect(listed.run).not.toHaveProperty('wait');
  expect(listed.waiting_kind).toBe(kind);
});
