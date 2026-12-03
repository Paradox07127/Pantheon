import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectGateRun } from '@pantheon/protocol';
import { mount, nodes, text, unmountAll } from './web-hook-host.js';

const mock = vi.hoisted(() => ({ board: {} as any, shell: {} as any }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({
  useShell: Object.assign((selector: any) => selector(mock.shell), {
    getState: () => mock.shell,
    setState: (patch: object) => Object.assign(mock.shell, patch),
  }),
  resolveTheme: () => 'light',
}));
import { QualityStrip } from '@/screens/changes/QualityStrip';
import { zh, zhf } from './i18n-setup.js';

type Result = ProjectGateRun['results'][number];
const passed = (name: string, over: Partial<Result> = {}): Result => ({
  name,
  command: ['pnpm', name],
  exit_code: 0,
  timed_out: false,
  duration_ms: 1000,
  ...over,
});
const failed = (name: string, over: Partial<Result> = {}): Result =>
  passed(name, { exit_code: 1, ...over });

let at = 0;
/**
 * A run of a session, or of a landing when the owner starts with `landing:`; first marks the
 * owner's first recorded run.
 */
const run = (owner: string, commit: string, results: Result[], first = false): ProjectGateRun => ({
  run_id: `run-${++at}`,
  commit,
  started_at: new Date(Date.UTC(2026, 10, 20, 10, at)).toISOString(),
  finished_at: new Date(Date.UTC(2026, 10, 20, 10, at, 30)).toISOString(),
  results,
  ...(first ? { first: true as const } : {}),
  ...(owner.startsWith('landing:')
    ? { landing_id: owner.slice('landing:'.length), branch: `docs/${owner}` }
    : { session_id: owner, session_title: `Session ${owner}` }),
});
let answers: Record<string, unknown>;
let query: ReturnType<typeof vi.fn>;
beforeEach(() => {
  at = 0;
  answers = {};
  query = vi.fn(async (method: string) =>
    method in answers
      ? { ok: true, value: answers[method] }
      : { ok: false, error: { code: 'not_found', message: method } },
  );
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {}, pantheon: { query } });
  mock.board = {
    board: {
      cursor: 1,
      projects: [{ id: 'alpha', name: 'Alpha' }],
      sessions: [],
      workspaces: [],
      session_turns: [],
    },
    events: [],
    status: { state: 'live' },
    resync: 0,
  };
  mock.shell = { openSession: vi.fn() };
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

async function strip(onOpenLanding = vi.fn()) {
  const h = mount(() =>
    QualityStrip({ projectId: 'alpha', onOpenLanding, landingIds: new Set(['docs']) }),
  );
  await h.flush();
  return h;
}
const group = (tree: unknown, id: string) =>
  nodes(tree as ReactElement).find(
    (n) => n.props.role === 'group' && n.props['aria-label'] === zh(id),
  );

describe('quality strip', () => {
  const runs = [
    run('refunds', 'b', [passed('test')]),
    run('landing:docs', 'c', [passed('test')], true),
    run('refunds', 'b', [failed('test')], true),
    run('webhooks', 'd', [passed('test')], true),
  ];

  it('shows the first-pass rate with its count and names the flaky steps', async () => {
    answers = { 'project.gates.history': { runs }, 'project.review.metrics': [] };
    const h = await strip();
    expect(h.value.props['aria-label']).toBe(zh('changes.quality.label'));
    expect(text(group(h.value, 'changes.quality.firstPass'))).toBe(
      zh('changes.quality.firstPass') +
        '67%' +
        zhf('changes.quality.firstPassCount', { passed: 2, total: 3 }),
    );
    const flaky = group(h.value, 'changes.quality.flaky');
    expect(
      nodes(flaky)
        .filter((n) => n.type === 'li')
        .map((n) => text(n)),
    ).toEqual(['test']);
    expect(text(flaky)).toBe(`${zh('changes.quality.flaky')}1test`);
  });

  it('counts each outcome of a reviewer in its own cell of the adoption matrix', async () => {
    answers = {
      'project.gates.history': { runs: [] },
      'project.review.metrics': [
        {
          runtime: 'codex',
          reviews: 3,
          reviews_without_findings: 0,
          findings: 10,
          unresolved: 1,
          fixed: 4,
          intentional: 1,
          not_worth_it: 1,
          wrong: 0,
          invalid: 3,
        },
      ],
    };
    const h = await strip();
    const adoption = group(h.value, 'changes.quality.adoption');
    const cells = nodes(adoption).filter((n) => n.props.role === 'cell');
    expect(cells.slice(0, 4).map((n) => n.props['aria-label'])).toEqual(
      (
        [
          ['changes.quality.unresolved', 1],
          ['changes.quality.adopted', 4],
          ['changes.quality.dismissed', 2],
          ['changes.quality.invalid', 3],
        ] as const
      ).map(([outcome, count]) =>
        zhf('changes.quality.cell', { runtime: 'Codex', outcome: zh(outcome), count }),
      ),
    );
    expect(cells.map((n) => text(n))).toEqual(['1', '4', '2', '3', '40%']);
    const row = nodes(adoption).find((n) => n.props.role === 'row' && n.key === 'codex');
    expect(row?.props['aria-label']).toBe(
      zhf('changes.quality.outcomes', {
        runtime: 'Codex',
        findings: 10,
        unresolved: 1,
        adopted: 4,
        dismissed: 2,
        invalid: 3,
      }),
    );
  });

  it('shows a dash for adoption when there is no review data', async () => {
    answers = { 'project.gates.history': { runs: [] }, 'project.review.metrics': [] };
    const h = await strip();
    const adoption = group(h.value, 'changes.quality.adoption');
    expect(nodes(adoption).some((n) => n.props.role === 'table')).toBe(false);
    expect(text(adoption)).toBe(`${zh('changes.quality.adoption')}—`);
  });
});
