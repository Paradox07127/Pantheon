import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { EnvironmentCheck as Check, ProjectBaseline } from '@pantheon/domain';
import type { BridgeResult } from '@pantheon/protocol';
import { type HookHost, find, mount, nodes, text, unmountAll } from './web-hook-host.js';
import { zh, zhf } from './i18n-setup.js';
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true, useId: 'ev' }),
);
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
vi.mock('@/data/facts-read', () => ({ useFactsRead: () => ({ read: null }) }));
vi.mock('@/data/intro-read', () => ({ useIntroRead: () => ({ read: null }) }));
vi.mock('@/data/app-settings', () => ({ useAppSettings: () => ({ settings: null }) }));
import { EnvironmentCheck, type PlannedCommands } from '@/components/EnvironmentCheck';
import { useBoard } from '@/data/board';
import { durationText } from '@/lib/time-text';

type Command = { type: string; input: Record<string, unknown>; expected_revision: number | null };

const ROOT = '/work/alpha';
const env = (id: string, values?: Record<string, string | number>) =>
  values ? zhf(`components.environment.${id}`, values) : zh(`components.environment.${id}`);
// Each test reads its own project, so no cached read of another test shows.
let project_id = '';
let tests = 0;

const bridge = {
  checks: [] as Check[],
  queries: [] as { method: string; params: Record<string, string> }[],
  replies: [] as BridgeResult<unknown>[],
  commands: [] as Command[],
  async query(method: string, params: Record<string, string>): Promise<BridgeResult<unknown>> {
    bridge.queries.push({ method, params });
    if (method === 'project.environment.checks') return { ok: true, value: bridge.checks };
    return { ok: false, error: { code: 'unknown_route', message: method } };
  },
  async command(command: Command): Promise<BridgeResult<unknown>> {
    bridge.commands.push(command);
    return bridge.replies.shift() ?? { ok: true, value: [] };
  },
};

const lint = { name: 'lint', argv: ['pnpm', 'lint'] };
const test = { name: 'test', argv: ['pnpm', 'test'] };
const build = { name: 'build', argv: ['pnpm', 'build'] };
const planned = (root = ROOT): PlannedCommands => [{ root, commands: [lint, test, build] }];

const check = (patch: Partial<Check> = {}): Check => ({
  id: `check-${patch.root ?? ROOT}`,
  revision: 2,
  project_id,
  root: ROOT,
  commit: '4f68ad1e0c',
  cause: { kind: 'user' },
  state: 'passed',
  commands: [
    {
      name: 'setup',
      argv: ['pnpm', 'install'],
      exit_code: 0,
      duration_ms: 38_000,
      output_tail: '',
    },
    { ...lint, exit_code: 0, duration_ms: 14_000, output_tail: 'clean' },
    { ...test, exit_code: 0, duration_ms: 112_000, output_tail: 'ok' },
    { ...build, exit_code: 0, duration_ms: 48_000, output_tail: 'built' },
  ],
  started_at: Date.now() - 300_000,
  finished_at: Date.now() - 100_000,
  ...patch,
});
const failedCheck = (patch: Partial<Check> = {}) =>
  check({
    state: 'failed',
    reason_code: 'checks_failed',
    commands: [
      {
        name: 'setup',
        argv: ['pnpm', 'install'],
        exit_code: 0,
        duration_ms: 38_000,
        output_tail: '',
      },
      { ...lint, exit_code: 0, duration_ms: 14_000, output_tail: 'clean' },
      {
        ...test,
        exit_code: 1,
        duration_ms: 112_000,
        output_tail: 'AssertionError: expected 1250 to be 1200',
        failure_class: 'code',
      },
    ],
    ...patch,
  });

async function show(props: Partial<Parameters<typeof EnvironmentCheck>[0]> = {}) {
  const h = mount(() => EnvironmentCheck({ project_id, planned: planned(), ...props }));
  await h.flush();
  return h;
}
const tree = (h: HookHost<any>) => h.value as ReactNode;
const labelled = (t: ReactNode, label: string) => find(t, (n) => n.props['aria-label'] === label);
const run = (h: HookHost<any>) =>
  find(tree(h), (n) => n.type === 'button' && [env('check'), env('again')].includes(text(n)));
const roots = (h: HookHost<any>) =>
  nodes(tree(h)).filter(
    (n) => n.props.role === 'group' && n.props['aria-label']?.includes('/work/'),
  );
const rows = (t: ReactNode) =>
  nodes(find(t, (n) => n.type === 'ul').props.children).filter((n) => n.type === 'li');
const glyphOf = (row: ReactElement<any>) =>
  find(row, (n) => n.props.role === 'img').props['aria-label'];
const press = async (h: HookHost<any>) => {
  run(h).props.onClick();
  await h.flush();
};

beforeEach(() => {
  project_id = `alpha-${++tests}`;
  bridge.checks = [];
  bridge.queries = [];
  bridge.replies = [];
  bridge.commands = [];
  vi.stubGlobal('window', { pantheon: bridge, addEventListener() {}, removeEventListener() {} });
  useBoard.setState({
    board: { cursor: 1, projects: [], sessions: [] },
    events: [],
    status: { state: 'live' },
  } as never);
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
  useBoard.setState({ board: null, events: [] } as never);
});

describe('the environment check', () => {
  it('lists each command of the newest check with its state and time, and the failed one with its log', async () => {
    bridge.checks = [failedCheck(), check({ id: 'older', started_at: 1, finished_at: 2 })];
    const h = await show();
    expect(text(run(h))).toBe(env('again'));
    const [root] = roots(h);
    expect(root!.props['aria-label']).toBe(env('root', { root: ROOT, state: env('failed') }));
    expect(text(root)).toContain('4f68ad1');
    expect(text(root)).not.toContain('4f68ad1e');
    const listed = rows(root);
    expect(listed.map((row) => text(row).split('pnpm')[0])).toEqual([
      'setup',
      'lint',
      'test',
      'build',
    ]);
    expect(listed.map(glyphOf)).toEqual([
      env('passed'),
      env('passed'),
      env('failedExit', { code: 1 }),
      env('notRun'),
    ]);
    expect(text(listed[1])).toContain(durationText(14_000));
    expect(text(listed[2])).toContain(durationText(112_000));
    expect(text(listed[3])).toContain(env('notRun'));
    const log = labelled(listed[2], env('log', { name: 'test' }));
    expect(log.type).toBe('pre');
    expect(text(log)).toBe('AssertionError: expected 1250 to be 1200');
    expect(text(listed[2])).toContain(env('failsOnCode'));
    for (const row of [listed[0], listed[1]])
      expect(nodes(row).filter((n) => n.type === 'pre')).toEqual([]);
  });
});

describe('the environment check of a baseline', () => {
  const baseline = (patch: Partial<ProjectBaseline> = {}): ProjectBaseline => ({
    id: 'baseline-1',
    revision: 4,
    project_id,
    state: 'submitted',
    session_id: 'session-1',
    runtime: 'claude',
    dropped: 0,
    facts_id: 'facts-1',
    created_at: 1,
    result: {
      folders: [
        {
          root: ROOT,
          gate: [
            { ...test, sources: [] },
            { ...build, sources: [] },
          ],
        },
      ],
    },
    ...patch,
  });

  it('reads and runs the checks of the baseline', async () => {
    const h = await show({ baseline: baseline() });
    expect(bridge.queries.at(-1)).toEqual({
      method: 'project.environment.checks',
      params: { project_id, baseline_id: 'baseline-1' },
    });
    await press(h);
    expect(bridge.commands.map((c) => c.input)).toEqual([
      { project_id, baseline_id: 'baseline-1' },
    ]);
  });
});
