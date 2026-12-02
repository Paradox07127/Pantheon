import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { FixtureAdapter } from '@pantheon/adapters';
import {
  id,
  type AgentEvent,
  type Approval,
  type Principal,
  type Project,
  type Review,
  type Session,
  type SessionTurn,
  type Workspace,
} from '@pantheon/domain';
import { agentEvent } from '../../packages/control/dist/agent.js';
import type { ControlContext } from '../../packages/control/dist/context.js';
import { awaitWorkspaceReady, eventually, settle, waitOutStatusReuse } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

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

/** Sets a budget of 100 input tokens and spends 150 of them in a turn of the session. */
function spendBudget(f: Fixture, sessionId: string) {
  let now = f.store.now();
  vi.spyOn(f.store, 'now').mockImplementation(() => now);
  f.call('workflow.policy.set', {
    project_id: f.project.id,
    project_budget: { input_tokens: 100 },
  });
  now += 1000;
  const spent = f.store.insert<SessionTurn>('session_turns', {
    id: id(),
    revision: 1,
    project_id: f.project.id,
    session_id: sessionId,
    input: 'A message',
    kind: 'send',
    delivery: 'delivered',
    state: 'completed',
    usage: { input_tokens: 150, output_tokens: 0 },
  });
  f.store.event('turn.completed', spent, f.project.id, {});
  now += 1000;
}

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

it.each([
  ['a script whose value is not a string', 'pnpm test', { scripts: { test: ['true'] } }],
  ['scripts as an array', 'pnpm run 0', { scripts: ['true'] }],
  ['an option-shaped script name', 'npm run -x', { scripts: { '-x': 'true' } }],
  ['a package.json link to another checkout', 'pnpm test', 'link'],
  ['a package.json directory', 'pnpm test', 'directory'],
  ['a package.json fifo', 'pnpm test', 'fifo'],
  [
    'a package.json over 1 MB',
    'pnpm test',
    { scripts: { test: 'true' }, padding: 'x'.repeat(1_000_001) },
  ],
] as const)(
  'leaves a script command to the user when the worktree has %s',
  async (_, command, manifest) => {
    const f = await workbenchFixture();
    const conductor = await openConductor(f);
    const own = await askingSession(f, conductor.id);
    const worktree = declareScripts(f, own.sessionId, []);
    const file = path.join(worktree, 'package.json');
    rmSync(file);
    if (manifest === 'directory') mkdirSync(file);
    else if (manifest === 'fifo') execFileSync('mkfifo', [file]);
    else if (manifest === 'link') {
      const elsewhere = path.join(f.source, 'elsewhere.json');
      writeFileSync(elsewhere, JSON.stringify({ scripts: { test: 'true' } }));
      symlinkSync(elsewhere, file);
    } else writeFileSync(file, JSON.stringify(manifest));
    f.call('workflow.policy.set', { project_id: f.project.id, main_agent_commands: true });
    const asked = own.ask('Bash', {}, command);
    expect(commandItems(f, conductor.id).find((item) => item.request === 'Bash')).toBeDefined();
    expect(commandItems(f, conductor.id)).not.toContainEqual(
      expect.objectContaining({ approval_id: asked.id }),
    );
  },
);

it.each(['approve', 'reject'] as const)(
  'checks the setting and the declared scripts before command %s',
  async (decision) => {
    const f = await workbenchFixture();
    const delivery = vi.spyOn(f.adapter, 'answerPermission').mockResolvedValue({ ok: true });
    const conductor = await openConductor(f);
    const own = await askingSession(f, conductor.id);
    declareScripts(f, own.sessionId, ['typecheck']);
    const asked = own.ask('Bash', { input: { command: 'pwd' } }, 'pnpm run typecheck');
    const decide = () => answer(f, conductor.id, own.sessionId, asked, decision);
    expect(
      refusal(() =>
        asSession(f, conductor.id, 'conductor.propose_setting', {
          command: 'workflow.policy.set',
          input: { project_budget: null, main_agent_commands: true },
          reason: 'Run the tests',
        }),
      ).code,
    ).toBe('invalid_input');
    const userOnly = { code: 'invalid_state', message: 'Only the user answers this request' };
    expect(refusal(decide)).toMatchObject(userOnly);
    f.call('workflow.policy.set', { project_id: f.project.id, main_agent_commands: true });
    expect(commandItems(f, conductor.id)).toContainEqual(
      expect.objectContaining({ approval_id: asked.id, command: 'pnpm run typecheck' }),
    );
    declareScripts(f, own.sessionId, ['test']);
    expect(refusal(decide)).toMatchObject(userOnly);
    declareScripts(f, own.sessionId, ['typecheck']);
    decide();
    await eventually(
      () => delivery.mock.calls.length > 0,
      () => f.control.tick(),
    );
    expect(delivery.mock.calls[0]).toEqual([
      expect.anything(),
      asked.request_id,
      decision === 'approve' ? 'allow' : 'deny',
    ]);
    expect(f.store.must<Approval>('approvals', asked.id).conductor_reason).toBe(
      'The task needs it',
    );
    expect(refusal(decide).code).toBe('approval_not_pending');
    const first = own.ask('Bash', {}, 'pnpm run typecheck');
    f.call('approval.respond', { approval_id: first.id, decision: 'reject' }, first.revision);
    expect(refusal(() => answer(f, conductor.id, own.sessionId, first, decision)).code).toBe(
      'approval_not_pending',
    );
  },
);

it.each([3, 20])('hands back command requests after %i main agent decisions', async (limit) => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const own = await askingSession(f, conductor.id);
  const other = await askingSession(f, conductor.id);
  declareScripts(f, own.sessionId, ['test']);
  declareScripts(f, other.sessionId, ['test']);
  f.call('workflow.policy.set', { project_id: f.project.id, main_agent_commands: true });
  vi.spyOn(f.store, 'now').mockReturnValue(f.store.now());
  const commands = Array.from({ length: limit }, () => own.ask('Bash', {}, 'pnpm test'));
  for (const [index, asked] of commands.reverse().entries())
    answer(
      f,
      conductor.id,
      own.sessionId,
      asked,
      limit === 3 || index % 3 !== 2 ? 'reject' : 'approve',
    );
  const next = own.ask('Bash', {}, 'pnpm test');
  for (const decision of ['approve', 'reject'] as const)
    expect(refusal(() => answer(f, conductor.id, own.sessionId, next, decision))).toMatchObject({
      code: 'invalid_state',
      message: expect.stringMatching(/this session.*go to the user/i),
    });
  expect(
    commandItems(f, conductor.id).find(
      (item) => item.session_id === own.sessionId && item.request === 'Bash',
    ),
  ).not.toHaveProperty('approval_id');
  // The last decided request is settled, not handed back.
  expect(
    refusal(() => answer(f, conductor.id, own.sessionId, commands.at(-1)!, 'reject')).code,
  ).toBe('approval_not_pending');
  answer(f, conductor.id, own.sessionId, own.question(), 'reject');
  answer(f, conductor.id, other.sessionId, other.ask('Bash', {}, 'pnpm test'), 'approve');
  f.call('approval.respond', { approval_id: next.id, decision: 'approve' }, next.revision);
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

it('answers a question that takes no own words only with its option labels, those of a multi-select one joined by ", "', async () => {
  const f = await workbenchFixture();
  vi.spyOn(f.adapter, 'answerPermission').mockResolvedValue({ ok: true });
  const conductor = await openConductor(f);
  const own = await askingSession(f, conductor.id);
  const questions = [
    { ...QUESTIONS[0]!, other: false },
    {
      question: 'Which checks?',
      header: 'Checks',
      options: [
        { label: 'lint', description: 'Style' },
        { label: 'test', description: 'Behaviour' },
      ],
      multiSelect: true,
      other: false,
    },
  ];
  const asked = own.ask('AskUserQuestion', { input: { questions }, questions });
  const approve = (answers: Record<string, string>) =>
    answer(f, conductor.id, own.sessionId, asked, 'approve', { answers });

  expect(
    refusal(() => approve({ 'Which package manager?': 'yarn', 'Which checks?': 'lint' })),
  ).toMatchObject({
    code: 'invalid_input',
    message: expect.stringContaining('Which package manager?'),
  });
  expect(
    refusal(() => approve({ 'Which package manager?': 'pnpm', 'Which checks?': 'lint, build' })),
  ).toMatchObject({ code: 'invalid_input', message: expect.stringContaining('Which checks?') });
  expect(f.store.must<Approval>('approvals', asked.id).state).toBe('pending');
  const answers = { 'Which package manager?': 'pnpm', 'Which checks?': 'lint, test' };
  expect(approve(answers)).toMatchObject({ state: 'approved' });
  expect(f.store.must<Approval>('approvals', asked.id).answers).toEqual(answers);
  expect(
    refusal(() =>
      answer(
        f,
        conductor.id,
        own.sessionId,
        own.ask('AskUserQuestion', { input: { questions }, questions }),
        'approve',
        {
          answers: { 'Which package manager?': 'pnpm', 'Which checks?': 'lint, lint' },
        },
      ),
    ).code,
  ).toBe('invalid_input');

  const text = [
    { question: 'Which name?', header: 'Name', options: [], multiSelect: false, other: false },
  ];
  const named = own.ask('AskUserQuestion', { input: { questions: text }, questions: text });
  expect(
    answer(f, conductor.id, own.sessionId, named, 'approve', { answers: { 'Which name?': 'cli' } }),
  ).toMatchObject({ state: 'approved' });
});

it('answers only the questions asked, declines without answers, and keeps its reason from the declined session', async () => {
  const f = await workbenchFixture();
  const delivered = vi.spyOn(f.adapter, 'answerPermission').mockResolvedValue({ ok: true });
  const conductor = await openConductor(f);
  const own = await askingSession(f, conductor.id);
  const asked = own.question();
  const answers = { 'Which package manager?': 'pnpm' };

  expect(
    refusal(() =>
      answer(f, conductor.id, own.sessionId, asked, 'approve', {
        answers: { ...answers, 'Which registry?': 'npmjs' },
      }),
    ).code,
  ).toBe('invalid_input');
  expect(
    refusal(() => answer(f, conductor.id, own.sessionId, asked, 'reject', { answers })).code,
  ).toBe('invalid_input');
  expect(answer(f, conductor.id, own.sessionId, asked, 'reject')).toMatchObject({
    state: 'rejected',
  });
  expect(f.store.must<Approval>('approvals', asked.id)).toMatchObject({
    state: 'rejected',
    conductor_reason: 'The task needs it',
  });
  await eventually(
    () => delivered.mock.calls.length > 0,
    () => f.control.tick(),
  );
  expect(JSON.stringify(delivered.mock.calls)).not.toContain('The task needs it');
});

it('takes whichever answer comes first, the user or the main agent', async () => {
  const f = await workbenchFixture();
  vi.spyOn(f.adapter, 'answerPermission').mockResolvedValue({ ok: true });
  const conductor = await openConductor(f);
  const own = await askingSession(f, conductor.id);
  const answers = { 'Which package manager?': 'pnpm' };

  const first = own.question();
  f.call('approval.respond', { approval_id: first.id, decision: 'reject' }, first.revision);
  expect(
    refusal(() => answer(f, conductor.id, own.sessionId, first, 'approve', { answers })).code,
  ).toBe('approval_not_pending');

  const second = own.question();
  answer(f, conductor.id, own.sessionId, second, 'approve', { answers });
  const settled = f.store.must<Approval>('approvals', second.id);
  expect(
    refusal(() =>
      f.call('approval.respond', { approval_id: second.id, decision: 'reject' }, settled.revision),
    ).code,
  ).toBe('approval_not_pending');
  expect(f.store.must<Approval>('approvals', second.id)).toMatchObject({
    state: 'approved',
    decided_by: `session:${conductor.id}`,
  });
});

it('shows a conductor the questions of the sessions it spawned, and no request input', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const second = await openConductor(f);
  const own = await askingSession(f, conductor.id);
  const theirs = await askingSession(f, second.id);
  const asked = own.question();
  own.ask('Edit', { input: { file_path: 'src/answer.ts', old_string: 'a', new_string: 'b' } });
  theirs.ask('Edit', { input: { file_path: 'src/other.ts', old_string: 'a', new_string: 'b' } });

  const { items } = asSession<{ items: Record<string, unknown>[] }>(
    f,
    conductor.id,
    'conductor.needs_you',
    {},
  );

  expect(items).toContainEqual(
    expect.objectContaining({
      session_id: own.sessionId,
      approval_id: asked.id,
      request: 'AskUserQuestion',
      questions: QUESTIONS,
    }),
  );
  const permission = items.find(
    (item) => item.request === 'Edit' && item.session_id === own.sessionId,
  );
  const foreign = items.find((item) => item.session_id === theirs.sessionId);
  for (const item of [permission, foreign]) {
    expect(item).toMatchObject({ kind: 'permission' });
    for (const field of ['approval_id', 'input_summary', 'questions'])
      expect(item).not.toHaveProperty(field);
  }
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

it('steers the running turn of a session the conductor spawned', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const spawned = await spawn(f, conductor.id, script({ wait: 3000 }, { say: 'Done' }));
  await running(f, spawned);

  asSession(f, conductor.id, 'conductor.message', {
    session_id: spawned,
    text: 'Cover the tests too',
    mode: 'steer',
  });

  expect(f.turns(spawned).at(-1)).toMatchObject({
    input: fromConductor(f, conductor.id, 'Cover the tests too'),
    kind: 'steer',
  });
});

it('refuses to steer a spawned session that has no running turn and still sends to it', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const spawned = await spawn(f, conductor.id, 'Port the parser');
  await settle(f, row(f, spawned));
  const message = (mode: 'send' | 'steer') =>
    asSession<{ turn_id: string }>(f, conductor.id, 'conductor.message', {
      session_id: spawned,
      text: 'Cover the tests too',
      mode,
    });

  const steer = refusal(() => message('steer'));

  expect(steer).toMatchObject({ code: 'invalid_state', message: expect.stringContaining('send') });
  expect(f.turns(spawned)).toHaveLength(1);
  expect(message('send').turn_id).toBe(f.turns(spawned).at(-1)!.id);
  expect(f.turns(spawned).at(-1)!.kind).toBe('send');
});

it('refuses a send that would give a fifth spawned session a turn to take', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const idle = await spawn(f, conductor.id, 'Write the docs');
  await settle(f, row(f, idle));
  const busy: string[] = [];
  for (const input of ['Task one', 'Task two', 'Task three', 'Task four'])
    busy.push(await spawn(f, conductor.id, input));

  const error = refusal(() =>
    asSession(f, conductor.id, 'conductor.message', { session_id: idle, text: 'Add the index' }),
  );

  expect(error.code).toBe('resource_busy');
  expect(error.message).toContain('At most 4 spawned sessions take a turn at a time');
  for (const sessionId of busy) expect(error.message).toContain(sessionId);
  expect(f.turns(idle)).toHaveLength(1);
});

it.each(['send', 'steer'] as const)(
  'refuses to %s a message to a spawned session once the project spent its budget',
  async (mode) => {
    const f = await workbenchFixture();
    const conductor = await openConductor(f);
    const spawned = await spawn(f, conductor.id, 'Port the parser');
    await settle(f, row(f, spawned));
    spendBudget(f, conductor.id);

    const error = refusal(() =>
      asSession(f, conductor.id, 'conductor.message', {
        session_id: spawned,
        text: 'More',
        mode,
      }),
    );

    expect(error).toMatchObject({
      code: 'budget_exceeded',
      message: 'Project runtime budget is exhausted',
    });
    expect(f.turns(spawned)).toHaveLength(1);
  },
);

it('marks the message of the conductor as the main agent writing, not the user', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const spawned = await spawn(f, conductor.id, 'Port the parser');
  await settle(f, row(f, spawned));

  const { turn_id } = asSession<{ turn_id: string }>(f, conductor.id, 'conductor.message', {
    session_id: spawned,
    text: 'Add the tests',
  });

  const turn = f.store.must<SessionTurn>('session_turns', turn_id);
  expect(turn.origin).toBe('agent');
  expect(turn.input).toBe(
    `[Pantheon] From the main agent "${row(f, conductor.id).title ?? ''}":\nAdd the tests`,
  );
});

it('interrupts the running turn of a session the conductor spawned, then closes the session', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const spawned = await spawn(f, conductor.id, script({ wait: 5000 }, { say: 'Done' }));
  await running(f, spawned);

  asSession(f, conductor.id, 'conductor.stop', { session_id: spawned });
  await settle(f, row(f, spawned));
  expect(f.turns(spawned)[0]!.state).toBe('cancelled');
  expect(row(f, spawned).outcome).toBeUndefined();

  asSession(f, conductor.id, 'conductor.stop', { session_id: spawned, close: true });
  const stop = f.store.db
    .prepare("SELECT payload FROM events WHERE aggregate_id=? AND kind='session.stop_requested'")
    .get(spawned) as { payload: string };
  expect(JSON.parse(stop.payload)).toMatchObject({ by: 'agent' });
  await eventually(
    () => row(f, spawned).outcome === 'discarded',
    () => f.control.tick(),
  );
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

it('refuses to spawn a session once the project spent its budget', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  spendBudget(f, conductor.id);
  const sessions = f.store.list<Session>('sessions').length;

  const error = refusal(() =>
    asSession(f, conductor.id, 'conductor.spawn', { runtime: f.adapter.name, input: 'More' }),
  );

  expect(error).toMatchObject({
    code: 'budget_exceeded',
    message: 'Project runtime budget is exhausted',
  });
  expect(f.store.list<Session>('sessions')).toHaveLength(sessions);
});

it('lists the items waiting for the user to a conductor without the actions that answer them', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const stopping = await f.create('Stop the stuck run');
  await settle(f, stopping);
  // A stop the runtime never confirmed is an item waiting for the user.
  f.store.update(
    'sessions',
    { ...row(f, stopping.id), stop_requested: { reason: 'stuck', at: 0, by: 'user' } },
    row(f, stopping.id).revision,
  );

  const { items } = asSession<{ items: Record<string, unknown>[] }>(
    f,
    conductor.id,
    'conductor.needs_you',
    {},
  );

  expect(items).toContainEqual(
    expect.objectContaining({
      kind: 'session.failed',
      reason: 'stop_unconfirmed',
      session_id: stopping.id,
      created_at: expect.any(Number),
    }),
  );
  for (const item of items) {
    expect(item).not.toHaveProperty('actions');
    expect(item).not.toHaveProperty('primary');
    expect(item).not.toHaveProperty('binding');
  }
  expect(refusal(() => asSession(f, stopping.id, 'conductor.needs_you', {}, 'writer')).code).toBe(
    'permission_denied',
  );
  expect(refusal(() => f.call('conductor.needs_you', {})).code).toBe('permission_denied');
});

it('reads the project and, once the project turns memory on, reads and proposes memory as a conductor', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);

  const read = asSession<{ project: { id: string }; you: { session_id: string; role: string } }>(
    f,
    conductor.id,
    'project.read',
    { project_id: f.project.id },
  );
  expect(read.project.id).toBe(f.project.id);
  expect(read.you).toEqual({ session_id: conductor.id, role: 'conductor' });

  expect(() => asSession(f, conductor.id, 'memory.context', { project_id: f.project.id })).toThrow(
    'Action outside session role',
  );
  f.call('workflow.policy.set', { project_id: f.project.id, main_agent_tools: ['memory'] });
  const { signature } = asSession<{ signature: string }>(f, conductor.id, 'memory.context', {
    project_id: f.project.id,
  });
  const note = asSession<{ id: string; state: string }>(f, conductor.id, 'memory.propose', {
    project_id: f.project.id,
    key: 'parser/strategy',
    kind: 'note',
    text: 'The parser splits tokens on whitespace first.',
    based_on: signature,
  });
  expect(note.state).toBe('active');
  const found = asSession<{ items: { id: string }[] }>(f, conductor.id, 'memory.search', {
    project_id: f.project.id,
    q: 'parser',
  });
  expect(found.items.map((item) => item.id)).toContain(note.id);
  expect(asSession<{ id: string }>(f, conductor.id, 'memory.get', { memory_id: note.id }).id).toBe(
    note.id,
  );
  const decision = asSession<{ state: string }>(f, conductor.id, 'memory.propose', {
    project_id: f.project.id,
    key: 'parser/rule',
    kind: 'decision',
    text: 'Never parse in place.',
    based_on: asSession<{ signature: string }>(f, conductor.id, 'memory.context', {
      project_id: f.project.id,
    }).signature,
  });
  expect(decision.state).toBe('draft');
});

it('tells a conductor the usage of each session it spawned in read_state', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const spawned = await spawn(
    f,
    conductor.id,
    script({ write: { path: 'docs.txt', text: 'docs\n' } }, { commit: 'Write the docs' }),
  );
  await settle(f, row(f, spawned));
  f.store.update<Session>(
    'sessions',
    {
      ...row(f, spawned),
      usage: { input_tokens: 1200, cached_input_tokens: 800, output_tokens: 300 },
    },
    row(f, spawned).revision,
  );
  const [turn] = f.turns(spawned);
  const at = (kind: string) =>
    f.store.events(0, f.project.id, 10000, [kind]).find((event) => event.aggregate_id === turn!.id)!
      .created_at;

  waitOutStatusReuse();
  await f.prefetch();
  const state = await asSession<Promise<State>>(f, conductor.id, 'conductor.state', {});

  expect(state.spawned).toEqual([
    {
      session_id: spawned,
      title: row(f, spawned).title ?? '',
      runtime: f.adapter.name,
      state: 'open',
      usage: {
        input_tokens: 1200,
        output_tokens: 300,
        cached_input_tokens: 800,
        turns: 1,
        wall_ms: at('turn.completed') - at('turn.running'),
      },
    },
  ]);
  expect(state.changes.find((each) => each.id === `session:${spawned}`)).toBeDefined();
  for (const change of state.changes) expect(change).not.toHaveProperty('usage');
});

type State = {
  changes: Record<string, unknown>[];
  spawned: {
    session_id: string;
    usage: Record<string, unknown>;
    group?: string;
    outside_owns?: string[];
    outside_owns_unknown?: true;
  }[];
};

it('lists a spawned session with no commits in read_state with its usage', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const spawned = await spawn(f, conductor.id, 'Answer the question');
  await settle(f, row(f, spawned));
  f.store.update<Session>(
    'sessions',
    { ...row(f, spawned), usage: { input_tokens: 500, output_tokens: 40 } },
    row(f, spawned).revision,
  );

  const state = await asSession<Promise<State>>(f, conductor.id, 'conductor.state', {});

  expect(state.changes.map((each) => each.id)).not.toContain(`session:${spawned}`);
  expect(state.spawned).toEqual([
    expect.objectContaining({
      session_id: spawned,
      runtime: f.adapter.name,
      usage: { input_tokens: 500, output_tokens: 40, turns: 1, wall_ms: expect.any(Number) },
    }),
  ]);
});

it('shows a spawned session that reported only cost as tokens unreported, with no token counts', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const spawned = await spawn(f, conductor.id, 'Answer the question');
  await settle(f, row(f, spawned));
  f.store.update<Session>(
    'sessions',
    {
      ...row(f, spawned),
      usage: { input_tokens: 0, output_tokens: 0, cost_usd: 0.25, tokens_unreported: true },
    },
    row(f, spawned).revision,
  );

  const state = await asSession<Promise<State>>(f, conductor.id, 'conductor.state', {});

  const { usage } = state.spawned.find((each) => each.session_id === spawned)!;
  expect(usage).toMatchObject({ tokens_unreported: true, turns: 1 });
  for (const count of ['input_tokens', 'output_tokens', 'cached_input_tokens'])
    expect(usage, count).not.toHaveProperty(count);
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

it('ends the first message of a spawned session with what done means and reviews it item by item', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const acceptance = ['The parser keeps comments', 'Empty input gives an empty list'];
  const input = script({ write: { path: 'parser.txt', text: 'parser\n' } }, { commit: 'Port it' });

  const spawned = await spawn(f, conductor.id, input, { acceptance });
  await settle(f, row(f, spawned));
  const { review_id } = await asSession<Promise<{ review_id: string }>>(
    f,
    conductor.id,
    'conductor.review',
    { runtimes: [f.adapter.name], session_id: spawned },
  );

  expect(f.turns(spawned)[0]!.input).toBe(
    `${input}\n\nDone when:\n- The parser keeps comments\n- Empty input gives an empty list`,
  );
  const [reviewer] = f.store.must<Review>('reviews', review_id).session_ids;
  const prompt = f.turns(reviewer!)[0]!.input;
  const focus = prompt.slice(prompt.indexOf('Review focus:\n'), prompt.indexOf('\nChanges:\n'));
  expect(focus).toContain('verdict');
  for (const item of acceptance) expect(focus).toContain(`\n- ${item}\n`);
});

it('lists the changed files of a spawned session that lie outside the paths it owns', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const owning = await spawn(
    f,
    conductor.id,
    script(
      { write: { path: 'src/parser.txt', text: 'parser\n' } },
      { write: { path: 'README.md', text: 'readme\n' } },
      { commit: 'Port the parser' },
      { write: { path: 'src/lexer.txt', text: 'lexer\n' } },
      { write: { path: 'docs/notes.txt', text: 'notes\n' } },
    ),
    { owns: ['src/**'] },
  );
  const unbounded = await spawn(
    f,
    conductor.id,
    script({ write: { path: 'README.md', text: 'readme\n' } }),
  );
  await settle(f, row(f, owning));
  await settle(f, row(f, unbounded));

  const state = await asSession<Promise<State>>(f, conductor.id, 'conductor.state', {});

  const listed = (sessionId: string) =>
    state.spawned.find((each) => each.session_id === sessionId)!;
  expect([...(listed(owning).outside_owns as string[])].sort()).toEqual([
    'README.md',
    'docs/notes.txt',
  ]);
  expect(listed(unbounded)).not.toHaveProperty('outside_owns');
});

it('lists a file a spawned session moved out of the paths it does not own', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const owning = await spawn(
    f,
    conductor.id,
    script({ write: { path: 'src/parser.txt', text: 'parser\n' } }),
    { owns: ['src/**'] },
  );
  await settle(f, row(f, owning));
  const worktree = f.store.must<Workspace>('workspaces', row(f, owning).workspace_id!).path;
  git(worktree, 'mv', 'answer.txt', 'src/answer.txt');
  git(worktree, 'commit', '--quiet', '-m', 'Move the answer');

  const state = await asSession<Promise<State>>(f, conductor.id, 'conductor.state', {});

  const listed = state.spawned.find((each) => each.session_id === owning)!;
  expect(listed.outside_owns).toEqual(['answer.txt']);
});

it('says the owned paths of a spawned session could not be checked when its worktree cannot be read', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const owning = await spawn(
    f,
    conductor.id,
    script({ write: { path: 'src/a.txt', text: 'a\n' } }),
    {
      owns: ['src/**'],
    },
  );
  await settle(f, row(f, owning));
  const workspace = f.store.must<Workspace>('workspaces', row(f, owning).workspace_id!);
  f.store.update<Workspace>(
    'workspaces',
    { ...workspace, base_sha: '0'.repeat(40) },
    workspace.revision,
  );

  const state = await asSession<Promise<State>>(f, conductor.id, 'conductor.state', {});

  const listed = state.spawned.find((each) => each.session_id === owning)!;
  expect(listed).toMatchObject({ outside_owns_unknown: true });
  expect(listed).not.toHaveProperty('outside_owns');
});

it('starts one spawned session on each named runtime in one group, only when all of them fit', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const runtimes = [f.adapter.name, 'second-runtime', 'third-runtime'];
  for (const name of runtimes.slice(1)) {
    const adapter = new FixtureAdapter();
    adapter.name = name;
    f.control.adapters.set(name, adapter);
  }
  const busy = [await spawn(f, conductor.id, 'Task one'), await spawn(f, conductor.id, 'Task two')];
  const sessions = f.store.list<Session>('sessions').length;
  const many = (names: string[]) =>
    asSession<Promise<{ session_ids: string[] }>>(f, conductor.id, 'conductor.spawn', {
      runtimes: names,
      input: 'Port the parser',
      acceptance: ['The parser keeps comments'],
      owns: ['src/**'],
    });

  const refused = refusal(() => many(runtimes));
  expect(refused.code).toBe('resource_busy');
  expect(f.store.list<Session>('sessions')).toHaveLength(sessions);

  const { session_ids } = await many(runtimes.slice(1));
  expect(session_ids.map((sessionId) => row(f, sessionId).runtime)).toEqual(runtimes.slice(1));
  const [first, second] = session_ids.map((sessionId) => row(f, sessionId));
  expect(first!.contract).toEqual({
    acceptance: ['The parser keeps comments'],
    owns: ['src/**'],
    group: expect.any(String),
  });
  expect(second!.contract).toEqual(first!.contract);
  for (const sessionId of session_ids) {
    expect(row(f, sessionId).spawned_by).toEqual({ session_id: conductor.id });
    expect(f.turns(sessionId)[0]!.input).toBe(
      'Port the parser\n\nChange only these paths:\n- src/**\n\nDone when:\n- The parser keeps comments',
    );
  }
  for (const sessionId of [...busy, ...session_ids]) await settle(f, row(f, sessionId));
  const state = await asSession<Promise<State>>(f, conductor.id, 'conductor.state', {});
  const groups = new Map(state.spawned.map((each) => [each.session_id, each.group]));
  expect(session_ids.map((sessionId) => groups.get(sessionId))).toEqual([
    first!.contract!.group,
    first!.contract!.group,
  ]);
  for (const sessionId of busy) expect(groups.get(sessionId)).toBeUndefined();
});

it('refuses a spawn on several runtimes when one is out, though the project names a fallback', async () => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  f.call<Project>(
    'project.sessionDefaults.set',
    {
      project_id: f.project.id,
      runtime: f.adapter.name,
      permission_mode: 'ask',
      fallbacks: { lead: { runtime: f.adapter.name } },
    },
    f.store.must<Project>('projects', f.project.id).revision,
  );
  const sessions = f.store.list<Session>('sessions').length;

  const error = refusal(() =>
    asSession(f, conductor.id, 'conductor.spawn', {
      input: 'Port the parser',
      runtimes: ['missing-runtime', f.adapter.name],
    }),
  );

  expect(error.code).toBe('unsupported_capability');
  expect(f.store.list<Session>('sessions')).toHaveLength(sessions);
});

it.each([
  ['kind with runtime', { kind: 'frontend', runtime: 'claude' }],
  ['kind with runtimes', { kind: 'frontend', runtimes: ['claude', 'codex'] }],
  ['kind with model', { kind: 'frontend', model: 'design-model' }],
  ['kind with effort', { kind: 'frontend', effort: 'low' }],
  ['both runtime and runtimes', { runtime: 'fixture', runtimes: ['fixture', 'second-runtime'] }],
  ['neither runtime nor runtimes', {}],
  ['the same runtime twice', { runtimes: ['fixture', 'fixture'] }],
  ['a model with runtimes', { runtimes: ['fixture', 'second-runtime'], model: 'model' }],
  [
    'a first message over the limit after appending its contract',
    { runtime: 'fixture', input: 'a'.repeat(65530), owns: ['src/**'], acceptance: ['Tests pass'] },
  ],
])('refuses a spawn naming %s as invalid input', async (_, named) => {
  const f = await workbenchFixture();
  const conductor = await openConductor(f);
  const sessions = f.store.list<Session>('sessions').length;

  vi.spyOn(f.store, 'now').mockReturnValue(f.store.now());
  await expect(async () =>
    asSession(f, conductor.id, 'conductor.spawn', { input: 'Port the parser', ...named }),
  ).rejects.toMatchObject({ code: 'invalid_input' });
  expect(f.store.list<Session>('sessions')).toHaveLength(sessions);
});
