import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type {
  ExtensionInventory,
  NeedsYouItem,
  Principal,
  Project,
  ProposableSettingCommand,
  Session,
  SettingProposal,
  WorkflowPolicy,
} from '@pantheon/domain';
import { settle, user } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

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

/** The error a command throws, whether it runs at once or after reading git. */
async function refusal(run: () => unknown): Promise<{ code?: string; message?: string }> {
  try {
    await run();
  } catch (error) {
    return error as { code?: string; message?: string };
  }
  throw new Error('Expected the command to fail');
}

const project = (f: Fixture) => f.store.must<Project>('projects', f.project.id);
const policyRevision = (f: Fixture) =>
  f.store.get<WorkflowPolicy>('workflow_policies', f.project.id)?.revision ?? null;
const root = (f: Fixture) => f.project.roots[0]!;

const testCommand = { name: 'test', argv: ['node', '-e', '0'] };
const overrides = {
  disabled_mcp_servers: ['docs-server'],
  disabled_plugins: [],
  disabled_skills: [],
  disable_apps: false,
  disable_hooks: false,
};
const inventory: ExtensionInventory = {
  runtime: 'fixture',
  mcp_servers: [{ name: 'docs-server', enabled: true }],
  plugins: [],
  skills: [],
  apps: true,
  connectors: [],
  hooks: [],
};

/** What one proposable command changes, how it reads now, and the user's own change of it. */
interface SettingCase {
  input: (f: Fixture) => Record<string, unknown>;
  read: (f: Fixture) => Record<string, unknown>;
  before: Record<string, unknown>;
  /** The before needs-you shows, when it holds more than the value read. */
  shown?: Record<string, unknown>;
  after: Record<string, unknown>;
  change: (f: Fixture) => unknown;
}

const cases: Record<ProposableSettingCommand, SettingCase> = {
  'project.gate.set': {
    input: (f) => ({ root: root(f), commands: [testCommand], protected_paths: ['config/**'] }),
    read: (f) => ({
      commands: project(f).gates?.[root(f)] ?? [],
      protected_paths: project(f).protected_paths?.[root(f)] ?? [],
    }),
    before: { commands: [], protected_paths: [] },
    after: { commands: [testCommand], protected_paths: ['config/**'] },
    change: (f) =>
      f.call(
        'project.gate.set',
        {
          project_id: f.project.id,
          root: root(f),
          commands: [{ name: 'lint', argv: ['node', '-e', '1'] }],
        },
        project(f).revision,
      ),
  },
  'workflow.policy.set': {
    input: () => ({ project_budget: { input_tokens: 500000 } }),
    read: (f) => {
      const budget = f.store.get<WorkflowPolicy>('workflow_policies', f.project.id)?.project_budget;
      return { project_budget: budget ? { input_tokens: budget.input_tokens } : null };
    },
    before: { project_budget: null },
    after: { project_budget: { input_tokens: 500000 } },
    change: (f) =>
      f.call(
        'workflow.policy.set',
        { project_id: f.project.id, project_budget: { input_tokens: 900000 } },
        policyRevision(f),
      ),
  },
  'project.sessionDefaults.set': {
    input: (f) => ({ runtime: f.adapter.name, permission_mode: 'auto_edit' }),
    read: (f) => ({ session_defaults: project(f).session_defaults ?? null }),
    before: { session_defaults: null },
    shown: { session_defaults: null, inherited: null },
    after: { session_defaults: { runtime: 'fixture', permission_mode: 'auto_edit' } },
    change: (f) =>
      f.call(
        'project.sessionDefaults.set',
        { project_id: f.project.id, runtime: f.adapter.name, permission_mode: 'ask' },
        project(f).revision,
      ),
  },
  'project.extensions.set': {
    input: (f) => ({ runtime: f.adapter.name, overrides }),
    read: (f) => ({ overrides: project(f).extension_overrides?.[f.adapter.name] ?? null }),
    before: { overrides: null },
    after: { overrides },
    change: (f) =>
      f.call(
        'project.extensions.set',
        {
          project_id: f.project.id,
          runtime: f.adapter.name,
          overrides: { ...overrides, disable_hooks: true },
        },
        project(f).revision,
      ),
  },
};
const commands = Object.keys(cases) as ProposableSettingCommand[];

const REASON = 'The release needs it';

/** A conductor of a fresh fixture whose runtime lists its extensions. */
async function conductorFixture(options?: Parameters<typeof workbenchFixture>[0]) {
  const f = await workbenchFixture(options);
  const conductor = await openConductor(f);
  Object.assign(f.adapter, { inventory: vi.fn(async (_cwd: string) => inventory) });
  const propose = (command: string, input: Record<string, unknown>, reason = REASON) =>
    f.call<{ proposal_id: string }>(
      'conductor.propose_setting',
      { command, input, reason },
      null,
      principalOf(f, conductor.id, 'conductor'),
    );
  const items = () =>
    f.control
      .needsYou(user, f.project.id)
      .items.filter((item: NeedsYouItem) => item.kind === 'setting.proposed');
  const respond = (proposalId: string, decision: 'approve' | 'reject') =>
    f.call(
      'setting.proposal.respond',
      { proposal_id: proposalId, decision },
      f.store.must<SettingProposal>('setting_change_proposals', proposalId).revision,
    );
  const notices = () =>
    f
      .turns(conductor.id)
      .filter((turn) => turn.origin === 'notice')
      .map((turn) => turn.input);
  const row = (proposalId: string) =>
    f.store.must<SettingProposal>('setting_change_proposals', proposalId);
  return { f, conductor, propose, items, respond, notices, row };
}

it.each(commands)(
  'waits in needs-you with %s before and after, changes nothing until approved, then applies it and tells the main agent',
  async (command) => {
    const { f, conductor, propose, items, respond, notices, row } = await conductorFixture();
    const setting = cases[command];

    const { proposal_id } = propose(command, setting.input(f));

    expect(items()).toEqual([
      expect.objectContaining({
        source: { table: 'setting_change_proposals', id: proposal_id, revision: 1 },
        kind: 'setting.proposed',
        decision: 'other',
        reason: 'setting_proposed',
        session_id: conductor.id,
        primary: 'setting.proposal.respond',
        actions: [
          { command: 'setting.proposal.respond', allowed: true, decision: 'approve' },
          { command: 'setting.proposal.respond', allowed: true, decision: 'reject' },
        ],
        setting: expect.objectContaining({
          command,
          before: setting.shown ?? setting.before,
          after: setting.after,
          reason: REASON,
        }),
      }),
    ]);
    expect(setting.read(f)).toEqual(setting.before);
    expect(notices()).toEqual([]);

    await respond(proposal_id, 'approve');

    expect(setting.read(f)).toEqual(setting.after);
    expect(row(proposal_id)).toMatchObject({ state: 'approved', decided_at: expect.any(Number) });
    expect(items()).toEqual([]);
    expect(notices()).toEqual([`[setting] [Pantheon] approved: ${command} — ${REASON}`]);
  },
);

it.each([
  {
    what: 'a gate root outside the project',
    command: 'project.gate.set',
    input: (f: Fixture) => ({ root: path.dirname(root(f)), commands: [testCommand] }),
    named: 'not a project root',
  },
  {
    what: 'a gate command timeout',
    command: 'project.gate.set',
    input: (f: Fixture) => ({ root: root(f), commands: [{ ...testCommand, timeout_ms: 60000 }] }),
    named: 'timeout_ms',
  },
  ...['auto', 'full_access'].map((mode) => ({
    what: `the permission mode ${mode}`,
    command: 'project.sessionDefaults.set',
    input: (f: Fixture) => ({ runtime: f.adapter.name, permission_mode: mode }),
    named: mode,
  })),
])('refuses a proposal that sets $what as input that does not fit', async (unfit) => {
  const { f, propose } = await conductorFixture();

  const error = await refusal(() => propose(unfit.command, unfit.input(f)));

  expect(error).toMatchObject({
    code: 'invalid_input',
    message: expect.stringContaining(unfit.named),
  });
  expect(f.store.list<SettingProposal>('setting_change_proposals')).toEqual([]);
});

it.each(['conductor', 'writer', 'personal'] as const)(
  'refuses setting.proposal.respond from a %s principal and leaves the proposal pending',
  async (role) => {
    const { f, conductor, propose, row } = await conductorFixture();
    const { proposal_id } = propose('workflow.policy.set', cases['workflow.policy.set'].input(f));
    const principal: Principal =
      role === 'personal'
        ? ({ id: 'personal:agent', role } as Principal)
        : principalOf(
            f,
            role === 'conductor' ? conductor.id : (await f.create('Write the docs')).id,
            role,
          );

    const error = await refusal(() =>
      f.call(
        'setting.proposal.respond',
        { proposal_id, decision: 'approve' },
        row(proposal_id).revision,
        principal,
      ),
    );

    expect(error.code).toBe('permission_denied');
    expect(row(proposal_id).state).toBe('pending');
    expect(cases['workflow.policy.set'].read(f)).toEqual({ project_budget: null });
  },
);
