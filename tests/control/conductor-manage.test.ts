import { rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type {
  AgentEvent,
  Approval,
  Principal,
  Project,
  Session,
  Workspace,
} from '@pantheon/domain';
import { agentEvent } from '../../packages/control/dist/agent.js';
import type { ControlContext } from '../../packages/control/dist/context.js';
import { awaitWorkspaceReady, eventually, settle } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

const row = (f: Fixture, sessionId: string) => f.store.must<Session>('sessions', sessionId);
const script = (...steps: object[]) => `fixture-script\n${JSON.stringify(steps)}`;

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

/** Sends the command as the session's credential; role conductor unless named. */
const asSession = <T = unknown>(
  f: Fixture,
  sessionId: string,
  type: Parameters<Fixture['call']>[0],
  input: Record<string, unknown>,
  role: Principal['role'] = 'conductor',
) => f.call<T>(type, input, null, principalOf(f, sessionId, role));

const spawn = async (f: Fixture, conductorId: string, input: string, extra = {}) =>
  (
    await asSession<Promise<{ session_id: string }>>(f, conductorId, 'conductor.spawn', {
      runtime: f.adapter.name,
      input,
      ...extra,
    })
  ).session_id;

function refusal(fn: () => unknown): { code?: string; message?: string; name?: string } {
  try {
    fn();
  } catch (error) {
    return error as { code?: string; message?: string; name?: string };
  }
  throw new Error('Expected the command to fail');
}

/** The input a spawned session receives for the conductor's message. */
const fromConductor = (f: Fixture, conductorId: string, text: string) =>
  `[Pantheon] From the main agent "${row(f, conductorId).title ?? ''}":\n${text}`;

async function running(f: Fixture, sessionId: string) {
  await awaitWorkspaceReady(f.control, row(f, sessionId).workspace_id!);
  await eventually(
    () => f.turns(sessionId).at(-1)?.state === 'running',
    () => f.control.tick(),
  );
}

const ctxOf = (f: Fixture) => (f.control as unknown as { ctx: ControlContext }).ctx;

const QUESTIONS = [
  {
    question: 'Which package manager?',
    header: 'Tooling',
    options: [
      { label: 'pnpm', description: 'Workspace default' },
      { label: 'npm', description: 'Bundled with node' },
    ],
    multiSelect: false,
  },
];

/** A session the conductor spawned, with a running turn whose requests ask raises. */
async function askingSession(f: Fixture, conductorId: string) {
  const sessionId = await spawn(f, conductorId, script({ hang: true }));
  await running(f, sessionId);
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
  const question = () =>
    ask('AskUserQuestion', { input: { questions: QUESTIONS }, questions: QUESTIONS });
  return { sessionId, ask, question };
}

/** The conductor's answer to a request of the session. */
const answer = (
  f: Fixture,
  conductorId: string,
  sessionId: string,
  approval: Approval,
  decision: 'approve' | 'reject',
  extra: Record<string, unknown> = {},
) =>
  asSession<Approval>(f, conductorId, 'conductor.answer', {
    session_id: sessionId,
    approval_id: approval.id,
    decision,
    reason: 'The task needs it',
    ...extra,
  });

it('answers a question of a session the conductor spawned with its reason, and no request of another session', async () => {
  const f = await workbenchFixture();
  vi.spyOn(f.adapter, 'answerPermission').mockResolvedValue({ ok: true });
  const conductor = await openConductor(f);
  const second = await openConductor(f);
  const own = await askingSession(f, conductor.id);
  const theirs = await askingSession(f, second.id);
  const asked = own.question();
  const elsewhere = theirs.question();
  const answers = { 'Which package manager?': 'pnpm' };

  // The receipt leaves the request input out, as read_needs_you does.
  expect(
    answer(f, conductor.id, own.sessionId, asked, 'approve', {
      answers,
      reason: 'The workspace uses pnpm',
    }),
  ).toEqual({ approval_id: asked.id, state: 'approved' });
  expect(f.store.must<Approval>('approvals', asked.id)).toMatchObject({
    state: 'approved',
    answers,
    decided_by: `session:${conductor.id}`,
    conductor_reason: 'The workspace uses pnpm',
  });
  expect(
    f.store
      .events(0, f.project.id, 10000, ['approval.approved'])
      .find((event) => event.aggregate_id === asked.id)?.payload,
  ).toMatchObject({
    decided_by: `session:${conductor.id}`,
    conductor_reason: 'The workspace uses pnpm',
  });

  expect(refusal(() => answer(f, conductor.id, theirs.sessionId, elsewhere, 'reject')).code).toBe(
    'permission_denied',
  );
  expect(refusal(() => answer(f, conductor.id, own.sessionId, elsewhere, 'reject')).code).toBe(
    'not_found',
  );
  expect(f.store.must<Approval>('approvals', elsewhere.id).state).toBe('pending');
});

const commandItems = (f: Fixture, conductorId: string) =>
  asSession<{ items: Record<string, unknown>[] }>(f, conductorId, 'conductor.needs_you', {}).items;

/** The spawned session's worktree, with a package.json that declares these scripts. */
function declareScripts(f: Fixture, sessionId: string, scripts: string[]) {
  const worktree = f.store.must<Workspace>('workspaces', row(f, sessionId).workspace_id!).path;
  writeFileSync(
    path.join(worktree, 'package.json'),
    JSON.stringify({ scripts: Object.fromEntries(scripts.map((name) => [name, 'true'])) }),
  );
  return worktree;
}

it.each([
  [
    'gate commands',
    ['pnpm build', 'node scripts/check.mjs'],
    ['pnpm  build', 'pnpm build ', 'sh -c pnpm build', 'pnpm lint'],
  ],
  [
    'declared scripts',
    ['pnpm test', 'npm test', 'pnpm run typecheck', 'npm run lint:web'],
    [
      'pnpm run missing',
      'yarn test',
      'pnpm typecheck',
      'pnpm exec vitest',
      'npm run typecheck -- --watch',
      'pnpm run typecheck && rm x',
      'pnpm\ttest',
      'pnpm test\n',
    ],
  ],
  [
    'other commands',
    [],
    ['ls', 'cat answer.txt', 'git status', 'rm -rf dist', 'curl x', 'npx foo', 'pnpm install'],
  ],
] as const)('lists only qualifying commands for %s', async (_, allowed, blocked) => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const own = await askingSession(f, conductor.id);
  declareScripts(f, own.sessionId, ['test', 'typecheck', 'lint:web']);
  await f.call<Project>(
    'project.gate.set',
    {
      project_id: f.project.id,
      root: f.source,
      commands: [
        { name: 'build', argv: ['pnpm', 'build'] },
        { name: 'check', argv: ['node', 'scripts/check.mjs'] },
        { name: 'quoted', argv: ['sh', '-c', 'pnpm build'] },
        { name: 'off', argv: ['pnpm', 'lint'], enabled: false },
      ],
    },
    f.store.must<Project>('projects', f.project.id).revision,
  );
  f.call('workflow.policy.set', { project_id: f.project.id, main_agent_commands: true });
  for (const command of [...allowed, ...blocked])
    own.ask('Bash', { input: { description: 'private detail' } }, command);
  const items = commandItems(f, conductor.id).filter((item) => item.session_id === own.sessionId);
  expect(
    items
      .filter((item) => item.approval_id)
      .map((item) => item.command)
      .sort(),
  ).toEqual([...allowed].sort());
  expect(JSON.stringify(items)).not.toContain('private detail');
});

it('leaves a script command to the user when the worktree has a package.json link to another checkout', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const own = await askingSession(f, conductor.id);
  const worktree = declareScripts(f, own.sessionId, []);
  const file = path.join(worktree, 'package.json');
  rmSync(file);
  const elsewhere = path.join(f.source, 'elsewhere.json');
  writeFileSync(elsewhere, JSON.stringify({ scripts: { test: 'true' } }));
  symlinkSync(elsewhere, file);
  f.call('workflow.policy.set', { project_id: f.project.id, main_agent_commands: true });
  const asked = own.ask('Bash', {}, 'pnpm test');
  expect(commandItems(f, conductor.id).find((item) => item.request === 'Bash')).toBeDefined();
  expect(commandItems(f, conductor.id)).not.toContainEqual(
    expect.objectContaining({ approval_id: asked.id }),
  );
});

it('leaves a permission request, a request titled AskUserQuestion whose questions were not read, and a secret question to the user', async () => {
  const f = await workbenchFixture();
  vi.spyOn(f.adapter, 'answerPermission').mockResolvedValue({ ok: true });
  const conductor = await openConductor(f);
  const own = await askingSession(f, conductor.id);
  const edit = own.ask('Edit', {
    input: { file_path: 'src/answer.ts', old_string: 'a', new_string: 'b' },
  });
  const unread = own.ask('AskUserQuestion', { input: { questions: QUESTIONS } });
  const secretQuestions = [{ ...QUESTIONS[0]!, secret: true }];
  const secret = own.ask('AskUserQuestion', {
    input: { questions: secretQuestions },
    questions: secretQuestions,
  });
  const answers = { 'Which package manager?': 'pnpm' };

  for (const approval of [edit, unread, secret])
    for (const decision of ['reject', 'approve'] as const)
      expect(
        refusal(() =>
          answer(
            f,
            conductor.id,
            own.sessionId,
            approval,
            decision,
            approval !== edit && decision === 'approve' ? { answers } : {},
          ),
        ),
        `${decision} ${approval.tool}`,
      ).toMatchObject({ code: 'invalid_state', message: 'Only the user answers this request' });
  for (const approval of [edit, unread, secret])
    expect(f.store.must<Approval>('approvals', approval.id).state).toBe('pending');
});

it('sends a message to a session the conductor spawned, at most twice a minute to one session', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const spawned = await spawn(f, conductor.id, 'Port the parser');
  const other = await spawn(f, conductor.id, 'Write the docs');
  await settle(f, row(f, spawned));
  await settle(f, row(f, other));
  let skew = 0;
  vi.spyOn(f.store, 'now').mockImplementation(() => Date.now() + skew);
  const message = (sessionId: string, text: string) =>
    asSession<{ session_id: string; turn_id: string }>(f, conductor.id, 'conductor.message', {
      session_id: sessionId,
      text,
      mode: 'send',
    });

  for (const text of ['Add the tests', 'Cover the errors']) {
    const receipt = message(spawned, text);
    expect(receipt.session_id).toBe(spawned);
    expect(f.turns(spawned).at(-1)).toMatchObject({
      id: receipt.turn_id,
      input: fromConductor(f, conductor.id, text),
      kind: 'send',
    });
    await settle(f, row(f, spawned));
  }
  const limited = refusal(() => message(spawned, 'One more thing'));
  expect(limited.code).toBe('rate_limited');
  expect(f.turns(spawned).at(-1)!.input).toBe(fromConductor(f, conductor.id, 'Cover the errors'));
  // The limit counts each spawned session on its own.
  expect(message(other, 'Add the index').session_id).toBe(other);

  skew += 60_001;
  expect(message(spawned, 'One more thing').session_id).toBe(spawned);
});

it('refuses to message or stop a session the conductor did not spawn, and refuses other roles', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const second = await openConductor(f);
  const theirs = await spawn(f, second.id, 'Port the parser');
  const opened = await f.create('Plan the export');
  await settle(f, row(f, theirs));
  await settle(f, opened);
  const ownSpawned = await spawn(f, conductor.id, 'Write the docs');
  await settle(f, row(f, ownSpawned));

  for (const target of [theirs, opened.id, conductor.id]) {
    expect(
      refusal(() =>
        asSession(f, conductor.id, 'conductor.message', { session_id: target, text: 'Hello' }),
      ).code,
      target,
    ).toBe('permission_denied');
    expect(
      refusal(() => asSession(f, conductor.id, 'conductor.stop', { session_id: target })).code,
      target,
    ).toBe('permission_denied');
  }
  expect(
    refusal(() => f.call('conductor.message', { session_id: ownSpawned, text: 'Hello' })).code,
  ).toBe('permission_denied');
  expect(
    refusal(() => asSession(f, opened.id, 'conductor.stop', { session_id: ownSpawned }, 'writer'))
      .code,
  ).toBe('permission_denied');
  expect(f.turns(ownSpawned)).toHaveLength(1);
});

it('opens a spawned session in the permission mode it is given, at most auto_edit', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);

  const editing = await spawn(f, conductor.id, 'Port the parser', { permission_mode: 'auto_edit' });
  const asking = await spawn(f, conductor.id, 'Write the docs');

  expect(row(f, editing).permission_mode).toBe('auto_edit');
  expect(row(f, asking).permission_mode).toBe('ask');
  for (const mode of ['auto', 'full_access', 'plan'])
    expect(
      refusal(() =>
        asSession(f, conductor.id, 'conductor.spawn', {
          runtime: f.adapter.name,
          input: 'Delete everything',
          permission_mode: mode,
        }),
      ).name,
      mode,
    ).toBe('ZodError');
});

it('shows a session the names of the project environment variables without their values', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const project = f.store.must<Project>('projects', f.project.id);
  f.store.update<Project>(
    'projects',
    { ...project, env: { API_TOKEN: 'secret-value' } },
    project.revision,
  );
  type Read = { project: { env?: Record<string, string> } };

  const read = asSession<Read>(f, conductor.id, 'project.read', { project_id: f.project.id });

  expect(read.project.env).toEqual({ API_TOKEN: '' });
  expect(f.call<Read>('project.read', { project_id: f.project.id }).project.env).toEqual({
    API_TOKEN: 'secret-value',
  });
});
