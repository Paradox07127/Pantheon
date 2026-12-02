import { expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { Control } from '@pantheon/control';
import { FixtureAdapter } from '@pantheon/adapters';
import { Store } from '@pantheon/store';
import type {
  AgentEvent,
  AgentEventSink,
  Approval,
  Principal,
  Project,
  Session,
  SessionHandle,
  SessionTurn,
} from '@pantheon/domain';
import { command } from '@pantheon/protocol';
import { awaitWorkspaceReady, eventually, fixture, user } from '../helpers.js';
import { createVirtualClock } from '../acceptance/lib/clock.mjs';
import { git } from './workbench-fixture.js';

/** Worktree sessions branch from a commit of the project root. */
function commitProjectRoot(root: string) {
  git(root, 'init', '--quiet', '--initial-branch=main');
  writeFileSync(path.join(root, 'README.md'), 'fixture\n');
  git(root, 'add', '.');
  git(root, 'commit', '--quiet', '-m', 'Initial files');
}

async function approvalFixture() {
  const clock = createVirtualClock(1700000000000),
    adapter = new FixtureAdapter(),
    sinks = new Map<SessionHandle, AgentEventSink>(),
    resume = adapter.resume.bind(adapter);
  vi.spyOn(adapter, 'resume').mockImplementation(async (spec, nativeId, sink) => {
    const handle = await resume(spec, nativeId, sink);
    sinks.set(handle, sink);
    return handle;
  });
  vi.spyOn(adapter, 'send').mockImplementation(async (_handle, turn) => ({
    turn_id: turn.turn_id,
    status: 'delivered',
  }));
  let failpoint: string | undefined;
  const f = await fixture({
    adapter,
    now: clock.now,
    failpoint: (name) => {
      if (name === failpoint) throw new Error('Approval transaction interrupted');
    },
    managedWorkspaces: true,
  });
  commitProjectRoot(f.projectRoot);
  const answer = vi.spyOn(adapter, 'answerPermission').mockImplementation(async () => {
    f.store.transaction(() => {});
    return { ok: true };
  });
  const session = await f.call<Session>('session.create', {
    project_id: f.project.id,
    runtime: adapter.name,
    input: 'Request permission',
  });
  const principal: Principal = {
    id: 'approval-planner',
    role: 'planner',
    project_id: f.project.id,
  };
  const turn = f.store.list<SessionTurn>('session_turns')[0]!;
  await awaitWorkspaceReady(f.control, session.workspace_id!);
  await eventually(
    () => f.control.handles.has(turn.id),
    () => f.control.tick(),
  );
  const handle = f.control.handles.get(turn.id)!;
  let sequence = 10;
  const emit = (event: AgentEvent, target = handle) => sinks.get(target)!(event);
  const request = (
    input: Partial<Extract<AgentEvent, { kind: 'permission.requested' }>> = {},
    target = handle,
  ) => {
    const event: AgentEvent = {
      key: String(++sequence),
      provider_sequence: sequence,
      turn_id: turn.id,
      kind: 'permission.requested',
      request_id: 'native-permission',
      tool: 'tool.read',
      detail: { path: 'report.txt' },
      ...input,
    };
    emit(event, target);
    return f.store.list<Approval>('approvals').at(-1)!;
  };
  return {
    ...f,
    principal,
    session,
    turn,
    handle,
    clock,
    answer,
    emit,
    request,
    failAt: (name?: string) => {
      failpoint = name;
    },
    respond: (
      approval: Approval,
      decision: 'approve' | 'approve_session' | 'reject' = 'approve',
      actor = user,
      extra: { reason?: string; answers?: Record<string, string> } = {},
    ) =>
      f.call<Approval>(
        'approval.respond',
        { approval_id: approval.id, decision, ...extra },
        approval.revision,
        actor,
      ),
  };
}

it.each([
  [{ detail: { path: 'report.txt' } }, { detail: { path: 'changed.txt' } }],
  [{ command: 'git status' }, { command: 'git push' }],
])(
  'voids replaced input %j and prevents an old decision from answering its replacement',
  async (before, after) => {
    const f = await approvalFixture();
    try {
      const old = f.request(before),
        replacement = f.request(after);
      expect(f.store.must<Approval>('approvals', old.id)).toMatchObject({
        state: 'void',
        reason: 'input_replaced',
        revision: old.revision + 1,
      });
      expect(replacement.input_hash).not.toBe(old.input_hash);
      expect(() => f.respond(old)).toThrow(
        expect.objectContaining({ code: 'approval_not_pending' }),
      );
      f.respond(replacement);
      const latest = f.request({ detail: { path: 'latest.txt' } });
      await f.control.tick();
      expect(f.answer).not.toHaveBeenCalled();
      expect(f.store.must<Approval>('approvals', latest.id).state).toBe('pending');
      expect(f.control.needsYou(user).items.map((item) => item.source.id)).toEqual([latest.id]);
    } finally {
      await f.close();
    }
  },
);

it('keeps a permission request pending past an hour and delivers the late answer', async () => {
  const f = await approvalFixture();
  try {
    const approval = f.request();
    expect(f.store.list('timers')).toEqual([]);
    f.clock.advance(3600000 + 60000);
    await f.control.tick();
    expect(f.store.must<Approval>('approvals', approval.id)).toEqual(approval);
    expect(f.answer).not.toHaveBeenCalled();
    const item = f.control.needsYou(user).items.find((i) => i.source.id === approval.id)!;
    expect(item.actions).toEqual([{ command: 'approval.respond', allowed: true }]);
    expect(item.session_id).toBe(approval.session_id);
    f.respond(approval);
    await f.control.tick();
    expect(f.answer).toHaveBeenCalledExactlyOnceWith(f.handle, approval.request_id, 'allow');
  } finally {
    await f.close();
  }
});

it('records a session-wide approval as an allowed rule and delivers it as allow_session', async () => {
  const f = await approvalFixture();
  try {
    const shell = f.request({
      request_id: 'shell-request',
      tool: 'Bash',
      detail: { input: { command: '  pnpm test --filter web' }, tool_call_id: 'shell' },
    });
    expect(f.respond(shell, 'approve_session')).toMatchObject({ state: 'approved' });
    expect(f.store.must<Session>('sessions', f.session.id).allowed_rules).toEqual([
      'Bash(pnpm test)',
    ]);
    expect(f.store.events().filter((e) => e.kind === 'session.rule_allowed')).toEqual([
      expect.objectContaining({ aggregate_id: f.session.id, payload: { rule: 'Bash(pnpm test)' } }),
    ]);
    await f.control.tick();
    expect(f.answer).toHaveBeenCalledExactlyOnceWith(f.handle, 'shell-request', 'allow_session');
    const again = f.request({
      request_id: 'second-shell-request',
      tool: 'Bash',
      detail: { input: { command: 'pnpm test' }, tool_call_id: 'test' },
    });
    f.respond(again, 'approve_session');
    const fetch = f.request({
      request_id: 'fetch-request',
      tool: 'WebFetch',
      detail: { input: { url: 'https://example.invalid' }, tool_call_id: 'fetch' },
    });
    f.respond(fetch, 'approve_session');
    expect(f.store.must<Session>('sessions', f.session.id).allowed_rules).toEqual([
      'Bash(pnpm test)',
      'WebFetch',
    ]);
  } finally {
    await f.close();
  }
});

it('takes the session-wide rule from the request and never from a truncated input', async () => {
  const f = await approvalFixture();
  try {
    const truncated = f.request({
      request_id: 'truncated-request',
      tool: 'Bash',
      detail: { input: { command: `git ${'a'.repeat(4092)}`, truncated: true } },
    });
    expect(truncated.rule).toBeUndefined();
    expect(() => f.respond(truncated, 'approve_session')).toThrow(
      expect.objectContaining({ code: 'invalid_input' }),
    );
    const ruled = f.request({
      request_id: 'ruled-request',
      tool: 'Bash',
      rule: 'Bash(git status && git push)',
      command: 'git status && git push',
      detail: { input: { command: 'git status', truncated: true } },
    });
    expect(ruled.rule).toBe('Bash(git status && git push)');
    expect(ruled.command).toBe('git status && git push');
    f.respond(ruled);
    for (const event of f.store
      .events(0, f.project.id, 1000)
      .filter((event) => event.aggregate_id === ruled.id))
      expect(event.payload).not.toHaveProperty('command');
  } finally {
    await f.close();
  }
});

it('keeps the questions of an AskUserQuestion request and sends the answers back', async () => {
  const f = await approvalFixture();
  try {
    const questions = [
        {
          question: 'Which package manager?',
          header: 'Tooling',
          options: [
            { label: 'pnpm', description: 'Workspace default' },
            { label: 'npm', description: 'Bundled with node' },
          ],
          multiSelect: false,
        },
      ],
      approval = f.request({
        tool: 'AskUserQuestion',
        detail: { input: { questions }, tool_call_id: 'ask', questions },
      });
    expect(approval.questions).toEqual(questions);
    expect(f.store.events().find((e) => e.kind === 'approval.requested')?.payload).toMatchObject({
      questions,
    });
    expect(() => f.respond(approval)).toThrow(expect.objectContaining({ code: 'invalid_input' }));
    expect(() => f.respond(approval, 'approve_session', user, { answers: {} })).toThrow(
      expect.objectContaining({ code: 'invalid_input' }),
    );
    const answers = { 'Which package manager?': 'pnpm' };
    expect(f.respond(approval, 'approve', user, { answers })).toMatchObject({
      state: 'approved',
      answers,
    });
    await f.control.tick();
    expect(f.answer).toHaveBeenCalledExactlyOnceWith(
      f.handle,
      approval.request_id,
      'allow',
      answers,
    );
  } finally {
    await f.close();
  }
});

it.each(['approve', 'reject'] as const)(
  'delivers a user %s through the outbox once despite duplicate commands',
  async (decision) => {
    const f = await approvalFixture();
    try {
      const approval = f.request(),
        sent = command(
          user.id,
          'approval.respond',
          { approval_id: approval.id, decision },
          approval.revision,
        ),
        result = f.control.execute(user, sent),
        cursor = f.store.cursor();
      expect(result).toMatchObject({
        state: decision === 'approve' ? 'approved' : 'rejected',
        decided_by: user.id,
      });
      expect(f.control.execute(user, sent)).toEqual(result);
      expect(f.control.execute(user, { ...sent, command_id: 'another-response' })).toEqual(result);
      expect(f.control.execute(user, { ...sent, idempotency_key: 'another-key' })).toEqual(result);
      expect(f.store.cursor()).toBe(cursor);
      expect(f.store.pending().filter((out) => out.kind === 'permission.answer')).toHaveLength(1);
      expect(f.answer).not.toHaveBeenCalled();
      expect(() => f.respond(approval)).toThrow(
        expect.objectContaining({ code: 'approval_not_pending' }),
      );
      await f.control.tick();
      await f.control.tick();
      expect(f.answer).toHaveBeenCalledExactlyOnceWith(
        f.handle,
        approval.request_id,
        decision === 'approve' ? 'allow' : 'deny',
      );
      const eventKind = decision === 'approve' ? 'approval.approved' : 'approval.rejected';
      expect(f.store.events().filter((e) => e.kind === eventKind)).toHaveLength(1);
    } finally {
      await f.close();
    }
  },
);

it.each(['planner', 'writer', 'reviewer', 'personal'] as const)(
  'denies approval responses from a %s principal without changing pending state',
  async (role) => {
    const f = await approvalFixture();
    try {
      const approval = f.request();
      expect(() => f.respond(approval, 'approve', { ...f.principal, role })).toThrow(
        expect.objectContaining({ code: 'permission_denied' }),
      );
      expect(f.store.must<Approval>('approvals', approval.id)).toEqual(approval);
      expect(f.answer).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  },
);

it.each([0, 3600000])('keeps recovered approvals terminal %i ms after the request', async (ms) => {
  const f = await approvalFixture();
  try {
    const approval = f.request();
    f.clock.advance(ms);
    const recoveredStore = new Store(f.store.file, f.clock.now);
    try {
      const restarted = new Control(recoveredStore, f.files, [f.adapter]);
      await restarted.recover();
      const terminal = recoveredStore.must<Approval>('approvals', approval.id);
      expect(terminal).toMatchObject({ state: 'void', reason: 'session_lost' });
      await restarted.tick();
      await restarted.recover();
      await restarted.tick();
      expect(recoveredStore.must<Approval>('approvals', approval.id)).toEqual(terminal);
      expect(
        restarted.needsYou(user).items.filter((i) => i.source.table === 'approvals'),
      ).toMatchObject([
        {
          source: { id: approval.id },
          session_id: f.session.id,
          turn_id: f.turn.id,
          request_id: approval.request_id,
          status: 'void',
          reason: 'permission_voided',
          actions: [],
        },
      ]);
      expect(() =>
        restarted.execute(
          user,
          command(
            user.id,
            'approval.respond',
            { approval_id: approval.id, decision: 'approve' },
            terminal.revision,
          ),
        ),
      ).toThrow(expect.objectContaining({ code: 'approval_not_pending' }));
      expect(f.answer).not.toHaveBeenCalled();
      await restarted.shutdown();
    } finally {
      recoveredStore.close();
    }
  } finally {
    await f.close();
  }
});

it('projects pending approvals with project isolation', async () => {
  const f = await approvalFixture();
  try {
    const approval = f.request();
    f.store.insert<Project>('projects', { ...f.project, id: 'another-project' });
    const cursor = f.store.cursor(),
      items = f.control.needsYou(user, f.project.id).items;
    expect(items.map((item) => item.source.table)).toEqual(['approvals']);
    expect(items.find((item) => item.source.id === approval.id)).toMatchObject({
      created_at: approval.created_at,
      binding: {
        action: approval.tool,
        input_hash: approval.input_hash,
      },
    });
    expect(f.control.needsYou(user).items).toHaveLength(1);
    expect(f.control.needsYou(user, 'another-project').items).toEqual([]);
    expect(f.control.needsYou(f.principal).items).toEqual([]);
    expect(() => f.control.needsYou(f.principal, 'another-project')).toThrow(
      expect.objectContaining({ code: 'permission_denied' }),
    );
    expect(f.store.cursor()).toBe(cursor);
  } finally {
    await f.close();
  }
});
