import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import type { WorkflowPolicy } from '@pantheon/domain';
import type { BridgeResult, ProjectGateRun, WorkflowPolicyView } from '@pantheon/protocol';
import { find, mount, nodes, unmountAll } from './web-hook-host.js';
import { zh, zhf } from './i18n-setup.js';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
import { EnvironmentCheck } from '@/components/EnvironmentCheck';
import { GraphDiagram } from '@/components/visual/GraphDiagram';
import { useBoard } from '@/data/board';
import { approveNode, gateNode, WorkflowPath, workflowPath } from '@/screens/trace/WorkflowPath';

type Project = Parameters<typeof workflowPath>[0];
type Spec = ReturnType<typeof workflowPath>;

const WEB = '/work/web';
const API = '/work/api';
const NOW = new Date(2026, 10, 26, 15, 0).getTime();

const project = (patch: Partial<Project> = {}): Project => ({
  id: 'alpha',
  revision: 4,
  name: 'Alpha app',
  roots: [WEB, API],
  gates: {
    [WEB]: [
      { name: 'typecheck', argv: ['pnpm', 'typecheck'] },
      { name: 'lint', argv: ['pnpm', 'lint'], enabled: false },
      { name: 'unit tests', argv: ['pnpm', 'test', '--run'] },
    ],
    [API]: [{ name: 'go test', argv: ['go', 'test', './...'] }],
  },
  ...patch,
});

const policy = (patch: Partial<WorkflowPolicy> = {}): WorkflowPolicyView => ({
  id: 'alpha',
  revision: 2,
  project_id: 'alpha',
  policy_version: 2,
  defaults: {},
  ...patch,
});

const run = (
  finished: number,
  results: { name: string; command: string[]; exit_code?: number; skipped?: true }[],
): ProjectGateRun => ({
  run_id: `run-${finished}`,
  commit: 'abc1234',
  started_at: new Date(finished - 60_000).toISOString(),
  finished_at: new Date(finished).toISOString(),
  results,
});

const webPassed = (at: number) =>
  run(at, [
    { name: 'typecheck', command: ['pnpm', 'typecheck'], exit_code: 0 },
    { name: 'unit tests', command: ['pnpm', 'test', '--run'], exit_code: 0 },
  ]);

const node = (spec: Spec, id: string) => spec.nodes.find((n) => n.id === id);

describe('the workflow path', () => {
  it('draws the steps from starting a session to landing, left to right', () => {
    const spec = workflowPath(project(), policy(), [], NOW);
    expect(spec.direction).toBe('LR');
    expect(spec.nodes.map((n) => n.label)).toEqual([
      zh('trace.workflow.start'),
      zh('trace.workflow.review'),
      WEB,
      API,
      zh('trace.workflow.land'),
    ]);
  });

  it("waits for you before a protected folder's gate only on the way that changes protected files, and goes straight to the gate of a folder without", () => {
    const spec = workflowPath(
      project({ protected_paths: { [WEB]: ['migrations/**', 'package.json'] } }),
      policy(),
      [],
      NOW,
    );
    expect(spec.edges).toEqual(
      expect.arrayContaining([
        { from: 'start', to: approveNode(WEB), style: 'async' },
        { from: approveNode(WEB), to: gateNode(WEB), style: 'main' },
        { from: 'start', to: gateNode(WEB), style: 'main' },
        { from: gateNode(WEB), to: 'land', style: 'main' },
        { from: 'start', to: gateNode(API), style: 'main' },
        { from: gateNode(API), to: 'land', style: 'main' },
      ]),
    );
    expect(spec.edges.filter((e) => e.from.startsWith('gate:')).map((e) => e.to)).toEqual([
      'land',
      'land',
    ]);
    expect(node(spec, approveNode(API))).toBeUndefined();
  });
});

describe('the workflow tab', () => {
  const answers: Record<string, unknown> = {};
  const asked: Record<string, unknown> = {};
  beforeEach(() => {
    answers['workflow.policy'] = policy({ max_spawned: 3 });
    answers['project.gates.history'] = { runs: [webPassed(NOW)] };
    answers['project.environment.checks'] = [];
    vi.stubGlobal('window', {
      addEventListener() {},
      removeEventListener() {},
      pantheon: {
        async query(method: string, params: unknown): Promise<BridgeResult<unknown>> {
          asked[method] = params;
          return method in answers
            ? { ok: true, value: answers[method] }
            : { ok: false, error: { code: 'unknown_route', message: method } };
        },
      },
    });
    useBoard.setState({
      board: { cursor: 1, projects: [project()], sessions: [] },
      status: { state: 'live' },
    } as never);
  });
  afterEach(() => {
    unmountAll();
    vi.unstubAllGlobals();
    useBoard.setState({ board: null });
  });

  it("draws the project's path and offers the trial run of its gates under it", async () => {
    const h = mount(() => WorkflowPath({ projectId: 'alpha' }) as ReactElement);
    await h.flush();
    const all = nodes(h.value);
    const graph = all.findIndex((n) => n.type === GraphDiagram);
    expect(graph).toBeGreaterThanOrEqual(0);
    const spec = all[graph]!.props.spec as Spec;
    expect(node(spec, 'start')?.detail?.[0]).toBe(zhf('trace.workflow.start.max', { count: 3 }));
    expect(node(spec, gateNode(WEB))?.status).toBe('done');
    expect(all[graph]!.props.styleNames).toEqual({
      main: zh('trace.workflow.edge.direct'),
      async: zh('trace.workflow.edge.optional'),
    });
    const trial = all.findIndex((n) => n.props['aria-label'] === zh('trace.workflow.trial'));
    expect(trial).toBeGreaterThan(graph);
    const check = find(all[trial]!, (n) => n.type === EnvironmentCheck);
    expect(check.props).toEqual({
      project_id: 'alpha',
      planned: [
        {
          root: WEB,
          commands: [
            { name: 'typecheck', argv: ['pnpm', 'typecheck'] },
            { name: 'unit tests', argv: ['pnpm', 'test', '--run'] },
          ],
        },
        { root: API, commands: [{ name: 'go test', argv: ['go', 'test', './...'] }] },
      ],
    });
  });
});
