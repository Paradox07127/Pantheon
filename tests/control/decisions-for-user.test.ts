import { afterEach, expect, it, vi } from 'vitest';
import type {
  AgentEvent,
  Approval,
  Principal,
  Project,
  Session,
  SessionTurn,
  Workspace,
} from '@pantheon/domain';
import type { DecisionForUser } from '@pantheon/protocol';
import type { ControlContext } from '../../packages/control/dist/context.js';
import { agentEvent } from '../../packages/control/dist/agent.js';
import {
  awaitWorkspaceReady,
  eventually,
  fixture,
  insertSession,
  settle,
  user,
} from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

type Plain = Awaited<ReturnType<typeof fixture>>;
type Caller = Pick<Plain, 'call' | 'store' | 'project' | 'control'>;

const plains: Plain[] = [];
afterEach(async () => {
  for (const f of plains.splice(0)) await f.close();
});

async function plain(now?: () => number) {
  const f = await fixture({ managedWorkspaces: true, now });
  plains.push(f);
  return f;
}

const ctxOf = (f: Caller) => (f.control as unknown as { ctx: ControlContext }).ctx;

/** A session running a turn; prompt feeds it a runtime permission request. */
async function promptFixture() {
  const f = await workbenchFixture();
  vi.spyOn(f.adapter, 'send').mockImplementation(async (_handle, turn) => ({
    turn_id: turn.turn_id,
    status: 'delivered',
  }));
  vi.spyOn(f.adapter, 'answerPermission').mockResolvedValue({ ok: true });
  const session = await f.create('Build it');
  await awaitWorkspaceReady(f.control, session.workspace_id!);
  const turn: SessionTurn = f.turns(session.id)[0]!;
  await eventually(
    () =>
      f.control.handles.has(turn.id) &&
      f.store.must<Session>('sessions', session.id).state === 'running',
    () => f.control.tick(),
  );
  const worktree = f.store.must<Workspace>('workspaces', session.workspace_id!).path;
  let sequence = 100;
  const prompt = async (name: string, extra: Partial<AgentEvent> = {}) => {
    sequence++;
    agentEvent(ctxOf(f), session.id, {
      key: `prompt-${sequence}`,
      provider_sequence: sequence,
      turn_id: turn.id,
      kind: 'permission.requested',
      request_id: `request-${sequence}`,
      tool: 'Edit',
      detail: {
        input: { file_path: `${worktree}/src/${name}.ts`, old_string: 'a', new_string: 'b' },
      },
      ...extra,
    } as AgentEvent);
    await f.control.tick();
    return f.store.list<Approval>('approvals').at(-1)!;
  };
  /** A prompt the stored project rule for Edit answers. */
  let ruleAdded = false;
  const ruled = async (name: string) => {
    if (!ruleAdded) {
      const project = f.store.must<Project>('projects', f.project.id);
      f.store.update<Project>(
        'projects',
        { ...project, permission_rules: [{ rule: 'Edit', session_id: session.id, added_at: 0 }] },
        project.revision,
      );
    }
    ruleAdded = true;
    return prompt(name, { project_rule_supported: true });
  };
  return { f, session, prompt, ruled };
}

/** One row's fields, or each row's newest first. */
type Act = () => Promise<{ f: Caller; match: Record<string, unknown> | Record<string, unknown>[] }>;
const hang = `fixture-script\n${JSON.stringify([{ hang: true }])}`;

/** A main agent whose tools run as main; with running its first turn hangs, else it is idle. */
async function mainAgentFixture(running = false) {
  const f = await workbenchFixture();
  const conductor = await f.call<Promise<Session>>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    input: running ? hang : 'Ship the export',
    purpose: 'conductor',
  });
  if (running) {
    await awaitWorkspaceReady(f.control, conductor.workspace_id!);
    await eventually(
      () => f.turns(conductor.id).at(-1)?.state === 'running',
      () => f.control.tick(),
    );
  } else await settle(f, conductor);
  const main: Principal = {
    id: `session:${conductor.id}`,
    role: 'conductor',
    project_id: f.project.id,
    session_id: conductor.id,
    expires_at: f.store.now() + 60_000,
  };
  const as = <T>(type: Parameters<Plain['call']>[0], input: Record<string, unknown>) =>
    f.call<T>(type, input, null, main);
  /** A session the main agent spawns; with running its first turn hangs, else it is idle. */
  const spawn = async (extra: Record<string, unknown> = {}, running = false) => {
    const { session_id } = await as<Promise<{ session_id: string }>>('conductor.spawn', {
      runtime: f.adapter.name,
      input: running ? hang : 'Write the docs',
      ...extra,
    });
    const spawned = f.store.must<Session>('sessions', session_id);
    if (running) {
      await awaitWorkspaceReady(f.control, spawned.workspace_id!);
      await eventually(
        () => f.turns(session_id).at(-1)?.state === 'running',
        () => f.control.tick(),
      );
    } else await settle(f, spawned);
    return session_id;
  };
  return { f, conductor, as, spawn };
}

/** The row of what the main agent did to the session; no session once it was deleted. */
const acted = (
  conductor: Session,
  action: string,
  sessionId: string | undefined,
  reason?: string,
): Record<string, unknown> => ({
  kind: 'main_agent_action',
  at: expect.any(Number),
  event_id: expect.any(String),
  ...(sessionId ? { session_id: sessionId } : {}),
  action,
  main_agent_session_id: conductor.id,
  ...(reason ? { reason } : {}),
});

it.each<[string, Act, DecisionForUser['kind'] | undefined]>([
  [
    'a recorded user-token command in the action count',
    async () => {
      const f = await plain(() => 10_000);
      const session = insertSession(f);
      const event = f.store.event('session.ran_as_user', session, f.project.id, {
        command_type: 'review.range',
      });
      expect(f.control.projectBrief(user, f.project.id).items).toContainEqual({
        kind: 'decided',
        ref: { kind: 'decided', id: f.project.id },
        count: 1,
        types: { permission: 0, question: 0, action: 1 },
      });
      return {
        f,
        match: {
          at: event.created_at,
          event_id: event.event_id,
          session_id: session.id,
          command_type: 'review.range',
        },
      };
    },
    'ran_as_user',
  ],
  [
    'a prompt answered by a stored project rule',
    async () => {
      const { f, session, ruled } = await promptFixture();
      const approval = await ruled('a');
      return {
        f,
        match: { approval_id: approval.id, rule: 'Edit', session_id: session.id, tool: 'Edit' },
      };
    },
    'prompt_by_rule',
  ],
  [
    'a main agent starting a session',
    async () => {
      const { f, conductor, spawn } = await mainAgentFixture();
      const spawned = await spawn({ reason: 'The docs lag the flags' });
      return { f, match: acted(conductor, 'spawn', spawned, 'The docs lag the flags') };
    },
    'main_agent_action',
  ],
])('lists what %s decided', async (_label, act, kind) => {
  const { f, match } = await act();
  const { items } = f.control.decisionsForUser(user, f.project.id);
  expect(items).toEqual(
    kind ? [match].flat().map((each) => expect.objectContaining({ kind, ...each })) : [],
  );
  if (kind) expect(items[0]!.at).toBeGreaterThan(0);
});

it('refuses a principal of another project', async () => {
  const f = await plain();
  const stranger: Principal = {
    id: 'session:elsewhere',
    role: 'conductor',
    project_id: 'another-project',
    session_id: 'elsewhere',
    expires_at: f.store.now() + 60_000,
  };
  expect(() => f.control.decisionsForUser(stranger, f.project.id)).toThrow(
    expect.objectContaining({ code: 'permission_denied' }),
  );
});

/** A main agent and a session it spawned, whose running turn raises the requests ask gives it. */
async function spawnedFixture() {
  const f = await workbenchFixture();
  vi.spyOn(f.adapter, 'answerPermission').mockResolvedValue({ ok: true });
  const conductor = await f.call<Promise<Session>>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    input: 'Ship the export',
    purpose: 'conductor',
  });
  await settle(f, conductor);
  const main: Principal = {
    id: `session:${conductor.id}`,
    role: 'conductor',
    project_id: f.project.id,
    session_id: conductor.id,
    expires_at: f.store.now() + 60_000,
  };
  // Spawned by the user and marked, so no row of the spawn joins the answers.
  const { id: sessionId, workspace_id } = await f.create(hang);
  await awaitWorkspaceReady(f.control, workspace_id!);
  await eventually(
    () => f.turns(sessionId).at(-1)?.state === 'running',
    () => f.control.tick(),
  );
  const opened = f.store.must<Session>('sessions', sessionId);
  f.store.transaction(() =>
    f.store.update<Session>(
      'sessions',
      { ...opened, spawned_by: { session_id: conductor.id } },
      opened.revision,
    ),
  );
  const turn = f.turns(sessionId).at(-1)!;
  let sequence = 100;
  const ask = (tool: string, detail: unknown, command?: string) => {
    sequence++;
    agentEvent(ctxOf(f), sessionId, {
      key: `ask-${sequence}`,
      provider_sequence: sequence,
      turn_id: turn.id,
      kind: 'permission.requested',
      request_id: `request-${sequence}`,
      tool,
      detail,
      command,
    } as AgentEvent);
    return f.store.list<Approval>('approvals').at(-1)!;
  };
  const answer = (approval: Approval, input: Record<string, unknown>) =>
    f.call(
      'conductor.answer',
      { session_id: sessionId, approval_id: approval.id, ...input },
      null,
      main,
    );
  /** A question of the spawned session with the one question text given. */
  const question = (text: string) => {
    const questions = [
      {
        question: text,
        header: 'Tooling',
        options: [{ label: 'pnpm', description: 'Workspace default' }],
        multiSelect: false,
      },
    ];
    return ask('AskUserQuestion', { input: { questions }, questions });
  };
  return { f, conductor, main, sessionId, ask, answer, question };
}

it('lists what the main agent answered for the user with its answers and reason, and not what the user answered', async () => {
  const { f, conductor, sessionId, ask, answer, question } = await spawnedFixture();
  const asked = question('Which package manager?');
  const declined = question('Which registry?');
  const theUsers = ask('Bash', { input: { command: 'pnpm test' } });

  answer(asked, {
    decision: 'approve',
    answers: { 'Which package manager?': 'pnpm' },
    reason: 'The workspace uses pnpm',
  });
  answer(declined, { decision: 'reject', reason: 'The user picks the registry' });
  f.call('approval.respond', { approval_id: theUsers.id, decision: 'approve' }, theUsers.revision);

  expect(f.control.decisionsForUser(user, f.project.id).items).toEqual([
    expect.objectContaining({
      kind: 'answered_by_main_agent',
      approval_id: declined.id,
      session_id: sessionId,
      tool: 'AskUserQuestion',
      question: 'Which registry?',
      decision: 'reject',
      reason: 'The user picks the registry',
      main_agent_session_id: conductor.id,
    }),
    expect.objectContaining({
      kind: 'answered_by_main_agent',
      approval_id: asked.id,
      session_id: sessionId,
      tool: 'AskUserQuestion',
      question: 'Which package manager?',
      answers: { 'Which package manager?': 'pnpm' },
      decision: 'approve',
      reason: 'The workspace uses pnpm',
      main_agent_session_id: conductor.id,
    }),
  ]);
});
