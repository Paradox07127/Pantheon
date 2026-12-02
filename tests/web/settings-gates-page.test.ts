import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { WorkflowPolicy } from '@pantheon/domain';
import type { BridgeResult } from '@pantheon/protocol';
import { type HookHost, find, mount, nodes, text, unmountAll } from './web-hook-host.js';
import { zh } from './i18n-setup.js';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
import { useBoard } from '@/data/board';
import { t as format } from '@/i18n';
import { FolderGate, GatePolicy, ProtectedPaths } from '@/screens/settings/GatesPage';
import { useSettingsView } from '@/screens/settings/view';

type Command = { type: string; input: Record<string, unknown>; expected_revision: number | null };
type Project = Parameters<typeof FolderGate>[0]['project'];

const ROOT = '/work/alpha';
const steps = [
  { name: 'typecheck', argv: ['pnpm', 'typecheck'] },
  { name: 'unit tests', argv: ['pnpm', 'test'], timeout_ms: 90000 },
  { name: 'lint', argv: ['pnpm', 'lint'] },
];
let project: Project;

const bridge = {
  answers: {} as Record<string, unknown>,
  replies: [] as BridgeResult<unknown>[],
  commands: [] as Command[],
  async query(method: string): Promise<BridgeResult<unknown>> {
    return method in bridge.answers
      ? { ok: true, value: bridge.answers[method] }
      : { ok: false, error: { code: 'unknown_route', message: method } };
  },
  async command(command: Command): Promise<BridgeResult<unknown>> {
    bridge.commands.push(command);
    return bridge.replies.shift() ?? { ok: true, value: { revision: project.revision + 1 } };
  },
};

const policy = (patch: Partial<WorkflowPolicy> = {}): WorkflowPolicy => ({
  id: 'alpha',
  revision: 2,
  project_id: 'alpha',
  policy_version: 2,
  ...patch,
});

const runs = [
  {
    results: [
      { name: 'typecheck', command: ['pnpm', 'typecheck'], duration_ms: 8400 },
      { name: 'unit tests', command: ['pnpm', 'test'], skipped: true },
    ],
  },
  {
    results: [
      { name: 'typecheck', command: ['pnpm', 'typecheck'], duration_ms: 12000 },
      { name: 'unit tests', command: ['pnpm', 'test', '--old'], duration_ms: 31000 },
    ],
  },
];

const gate = (id: string, values?: Record<string, string | number>) =>
  format({ id: `settings.gate.${id}`, defaultMessage: '' }, values);
const NAME = gate('name');
const LINE = gate('line');
const ON_FAIL = gate('onFail');
async function folder(named = false, git = false) {
  const h = mount(() => FolderGate({ project, root: ROOT, named, git, runs }));
  await h.flush();
  return h;
}
async function fixLimit() {
  const h = mount(() => GatePolicy({ project }));
  await h.flush();
  return h;
}
const tree = (h: HookHost<any>) => h.value as ReactNode;
const labelled = (t: ReactNode, label: string) => find(t, (n) => n.props['aria-label'] === label);
const step = (h: HookHost<any>, n: number) => labelled(tree(h), gate('step', { n }));
const field = (h: HookHost<any>, n: number, label: string) => () =>
  find(step(h, n), (e) => e.type === 'input' && e.props['aria-label'] === label);
const sent = () => bridge.commands.map((c) => (c.input.commands as { name: string }[]) ?? c.input);
async function type(h: HookHost<any>, input: () => ReactElement<any>, value: string) {
  input().props.onChange({ target: { value } });
  await h.flush();
  input().props.onBlur();
  await h.flush();
}
/** The board catches up with the revision the last save returned. */
async function catchUp(h: HookHost<any>) {
  const last = bridge.commands.at(-1)!;
  project = {
    ...project,
    revision: project.revision + 1,
    gates: { [ROOT]: last.input.commands as never },
  };
  h.render();
  await h.flush();
}

beforeEach(() => {
  project = {
    id: 'alpha',
    revision: 4,
    name: 'Alpha app',
    roots: [ROOT],
    gates: { [ROOT]: steps },
  };
  bridge.answers = { 'workflow.policy': policy() };
  bridge.replies = [];
  bridge.commands = [];
  vi.stubGlobal('window', { pantheon: bridge });
  useBoard.setState({
    board: { cursor: 1, projects: [project], sessions: [] },
    status: { state: 'live' },
  } as never);
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
  useBoard.setState({ board: null });
  useSettingsView.setState({ open: false, page: 'general' });
});

describe('the gates page steps', () => {
  it('shows each step as one row of name over command, with no save button', async () => {
    const h = await folder();
    expect([1, 2, 3].map((n) => field(h, n, NAME)().props.value)).toEqual([
      'typecheck',
      'unit tests',
      'lint',
    ]);
    expect(field(h, 2, LINE)().props.value).toBe('pnpm test');
    expect(field(h, 2, gate('timeoutField'))().props.value).toBe('90');
    expect(
      nodes(tree(h)).filter((n) => n.type === 'button' && text(n) === zh('settings.common.save')),
    ).toEqual([]);
  });

  it('saves a step as soon as its field is left', async () => {
    const h = await folder();
    await type(h, field(h, 1, NAME), 'types');
    expect(bridge.commands).toHaveLength(1);
    expect(bridge.commands[0]).toMatchObject({
      type: 'project.gate.set',
      input: { project_id: 'alpha', root: ROOT },
      expected_revision: 4,
    });
    expect(sent()[0]).toEqual([{ ...steps[0], name: 'types' }, steps[1], steps[2]]);
    // Leaving a field that did not change sends nothing more.
    await catchUp(h);
    field(h, 2, NAME)().props.onBlur();
    await h.flush();
    expect(bridge.commands).toHaveLength(1);
  });
});

describe('the paths a merge changes only with your leave', () => {
  const PATH = gate('protectPath');
  async function paths() {
    const h = mount(() => ProtectedPaths({ project, root: ROOT, busy: false }));
    await h.flush();
    return h;
  }
  const input = (h: HookHost<any>) =>
    find(tree(h), (n) => n.type === 'input' && n.props['aria-label'] === PATH);

  it("adds a path or glob and removes another, saving each with the folder's steps", async () => {
    project = { ...project, protected_paths: { [ROOT]: ['config'] } };
    const h = await paths();
    input(h).props.onChange({ target: { value: ' migrations/**/*.sql ' } });
    await h.flush();
    input(h).props.onKeyDown({ key: 'Enter' });
    await h.flush();
    expect(bridge.commands).toMatchObject([
      {
        type: 'project.gate.set',
        input: {
          project_id: 'alpha',
          root: ROOT,
          commands: steps,
          protected_paths: ['config', 'migrations/**/*.sql'],
        },
        expected_revision: 4,
      },
    ]);
    expect(input(h).props.value).toBe('');
    project = {
      ...project,
      revision: 5,
      protected_paths: { [ROOT]: ['config', 'migrations/**/*.sql'] },
    };
    h.render();
    await h.flush();
    labelled(tree(h), gate('unprotect', { path: 'config' })).props.onClick();
    await h.flush();
    expect(bridge.commands[1]).toMatchObject({
      input: { root: ROOT, commands: steps, protected_paths: ['migrations/**/*.sql'] },
      expected_revision: 5,
    });
  });
});

describe('what a failed gate does and where the gates run', () => {
  it('sends only the choice for each of the two', async () => {
    for (const [from, to] of [
      ['stop', 'retry'],
      ['retry', 'stop'],
    ] as const) {
      bridge.answers['workflow.policy'] = policy({ gate_on_fail: from });
      bridge.commands = [];
      const h = await fixLimit();
      labelled(tree(h), ON_FAIL).props.onValueChange(to);
      await h.flush();
      expect(bridge.commands.map((c) => c.input)).toEqual([
        { project_id: 'alpha', gate_on_fail: to },
      ]);
    }
  });
});
