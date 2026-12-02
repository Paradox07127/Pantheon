import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SettingProposal } from '@pantheon/domain';
import type { ProjectLandingsCompare, ProjectStatusRead } from '@pantheon/protocol';
import { find, mount, named, nodes, text, unmountAll } from './web-hook-host.js';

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
import { StatusReview } from '@/screens/trace/StatusReview';
import { durationText } from '@/lib/time-text';
import { zh, zhf } from './i18n-setup.js';

const MIN = 60_000;
const NOW = new Date(2026, 10, 26, 15, 40).getTime();

const status = (): ProjectStatusRead => ({
  landings: {
    records: [
      {
        id: 'landing-refunds',
        revision: 1,
        project_id: 'p',
        session_id: 'session-refunds',
        state: 'landed',
        reason: null,
        ended_at: NOW - 30 * MIN,
        landed_sha: 'abc1234',
        gate_runs: 2,
        first_gate_passed: false,
        review_rounds: 2,
        turns: 4,
        input_tokens: 1000,
        output_tokens: 200,
        wall_ms: 40 * MIN,
      },
      {
        id: 'landing-branch',
        revision: 1,
        project_id: 'p',
        branch: 'feature/export',
        state: 'blocked',
        reason: 'conflict',
        ended_at: NOW - 20 * MIN,
        landed_sha: null,
        gate_runs: 1,
        first_gate_passed: true,
        review_rounds: 1,
        turns: 0,
        input_tokens: 0,
        output_tokens: 0,
        wall_ms: null,
      },
    ],
    landed: 1,
    blocked: 1,
    no_changes: 0,
    first_gate_pass_rate: 0.5,
    mean_review_rounds: 1.5,
    median_wall_ms: 40 * MIN,
  },
  waiting: {
    count: 3,
    total_ms: 17 * MIN,
    longest: [
      { session_id: 'session-refunds', kind: 'permission', wait_ms: 12 * MIN, open: true },
      { session_id: 'session-docs', kind: 'permission', wait_ms: 4 * MIN, open: false },
      { session_id: null, kind: 'permission', wait_ms: MIN, open: false },
    ],
  },
  time: {
    roles: [
      { role: 'user', turn_ms: 30 * MIN },
      { role: 'reviewer', turn_ms: 9 * MIN },
      { role: 'conductor', turn_ms: 0 },
    ],
    gate_ms: 6 * MIN,
    review_ms: 9 * MIN,
  },
  usage: [
    {
      role: 'user',
      turns: 4,
      input_tokens: 12000,
      cached_input_tokens: 3000,
      output_tokens: 2000,
    },
    {
      role: 'reviewer',
      turns: 2,
      input_tokens: 5000,
      cached_input_tokens: null,
      output_tokens: 500,
    },
    { role: 'conductor', turns: 0, input_tokens: 0, cached_input_tokens: null, output_tokens: 0 },
  ],
});

let answer: () => unknown;
let query: ReturnType<typeof vi.fn>;
// The setting comparison's reads, kept apart so query counts only project.status.read.
type Read = (method: string, input?: unknown) => Promise<unknown>;
let settingAnswer: (method: string) => unknown;
let settingQuery: ReturnType<typeof vi.fn<Read>>;
// Each test reads its own project, so no answer cached by another test shows first.
let projects = 0;
let projectId: string;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  projectId = `project-${++projects}`;
  answer = () => ({ ok: true, value: status() });
  const statusQuery = vi.fn<Read>(async () => answer());
  query = statusQuery;
  settingAnswer = () => ({ ok: true, value: { proposals: [] } });
  settingQuery = vi.fn<Read>(async (method) => settingAnswer(method));
  vi.stubGlobal('window', {
    addEventListener() {},
    removeEventListener() {},
    pantheon: {
      query: (method: string, input: unknown) =>
        (method === 'project.status.read' ? statusQuery : settingQuery)(method, input),
    },
  });
  mock.board = {
    board: { cursor: 1, projects: [], sessions: [] },
    events: [],
    status: { state: 'live' },
    resync: 0,
  };
  mock.shell = { openSession: vi.fn() };
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const TITLES: Record<string, string> = {
  'session-refunds': 'Refund idempotency',
  'session-docs': 'Export docs',
};
const panel = async (hasSession: (id: string) => boolean = (id) => id in TITLES) => {
  const h = mount(() =>
    StatusReview({
      projectId,
      titleOf: (id) => TITLES[id] ?? id,
      hasSession,
      range: 'today',
      onRange: vi.fn(),
      onClose: vi.fn(),
    }),
  );
  await h.flush();
  return h;
};
const section = (tree: unknown, id: string) =>
  find(tree as ReactElement, (n) => n.type === 'section' && n.props['aria-label'] === zh(id));
const labels = (tree: ReactElement) =>
  nodes(tree)
    .filter((n) => n.props.role === 'img')
    .map((n) => n.props['aria-label']);
const items = (tree: ReactElement) => nodes(tree).filter((n) => n.type === 'li');

describe('the recap window', () => {
  it('asks the daemon for today first and for the picked range after', async () => {
    const h = await panel();
    expect(query).toHaveBeenCalledWith('project.status.read', {
      project_id: projectId,
      from: String(new Date(2026, 10, 26).getTime()),
      to: String(new Date(2026, 10, 27).getTime()),
    });
    const range = find(
      h.value,
      (n) => n.props.role !== 'radio' && n.props['aria-label'] === zh('trace.recap.range'),
    );
    expect(range.props.value).toBe('today');
    const onRange = vi.fn();
    const week = mount(() =>
      StatusReview({
        projectId,
        titleOf: (id) => id,
        hasSession: () => true,
        range: 'week',
        onRange,
        onClose: vi.fn(),
      }),
    );
    await week.flush();
    expect(query).toHaveBeenLastCalledWith('project.status.read', {
      project_id: projectId,
      from: String(new Date(2026, 10, 20).getTime()),
      to: String(new Date(2026, 10, 27).getTime()),
    });
    find(
      week.value,
      (n) => n.props.role !== 'radio' && n.props['aria-label'] === zh('trace.recap.range'),
    ).props.onValueChange('month');
    expect(onRange).toHaveBeenCalledWith('month');
  });
});

describe('the recap', () => {
  it('counts the landings with their rates and lists each record', async () => {
    const h = await panel();
    const block = section(h.value, 'trace.recap.landings');
    expect(labels(block)).toEqual([
      `${zh('trace.recap.state.landed')} 1`,
      `${zh('trace.recap.state.blocked')} 1`,
      `${zh('trace.recap.state.noChanges')} 0`,
      `${zh('trace.recap.firstPass')} ${zhf('trace.recap.rate', { percent: 50 })}`,
      `${zh('trace.recap.reviewRounds')} 1.5`,
      `${zh('trace.recap.medianTime')} ${durationText(40 * MIN)}`,
    ]);
    const rows = items(block);
    expect(rows.map((row) => text(row))).toEqual([
      expect.stringMatching(new RegExp(`^Refund idempotency${zh('trace.recap.state.landed')}`)),
      expect.stringMatching(new RegExp(`^feature/export${zh('trace.recap.state.blocked')}`)),
    ]);
  });

  it('shows a failed read on one line with a retry that reads again', async () => {
    answer = () => ({ ok: false, error: { code: 'internal', message: 'disk full' } });
    const h = await panel();
    expect(nodes(h.value).some((n) => n.type === 'section')).toBe(false);
    const failure = named(h.value, 'LoadError');
    expect(failure.props.message).toContain('disk full');
    answer = () => ({ ok: true, value: status() });
    failure.props.onRetry();
    h.render();
    await h.flush();
    expect(query).toHaveBeenCalledTimes(2);
    expect(() => named(h.value, 'LoadError')).toThrow();
    expect(nodes(h.value).filter((n) => n.type === 'section')).toHaveLength(4);
  });
});

const proposal = (
  id: string,
  command: SettingProposal['command'],
  reason: string,
  decided_at: number,
): SettingProposal => ({
  id,
  revision: 2,
  project_id: 'p',
  session_id: 'conductor',
  command,
  input: {},
  reason,
  state: 'approved',
  before: {},
  created_at: decided_at - MIN,
  decided_at,
});
const PROPOSALS = [
  proposal('proposal-gate', 'project.gate.set', 'Run the type check before tests', NOW - 10 * MIN),
  proposal('proposal-extensions', 'project.extensions.set', 'Turn off the browser', NOW - 90 * MIN),
];
const comparison = (): ProjectLandingsCompare => ({
  before: {
    count: 10,
    landed: 9,
    blocked: 1,
    no_changes: 0,
    first_gate_pass_rate: 0.4,
    mean_review_rounds: 2.25,
    median_wall_ms: 30 * MIN,
    mean_tokens: 9000,
  },
  after: {
    count: 3,
    landed: 1,
    blocked: 2,
    no_changes: 0,
    first_gate_pass_rate: null,
    mean_review_rounds: 1,
    median_wall_ms: 12 * MIN,
    mean_tokens: 4000,
  },
});
const withProposals = (compare: () => unknown = () => ({ ok: true, value: comparison() })) => {
  settingAnswer = (method) =>
    method === 'project.setting_proposals'
      ? { ok: true, value: { proposals: PROPOSALS } }
      : compare();
};
const settingCalls = (method: string) =>
  settingQuery.mock.calls.filter(([called]) => called === method).map(([, input]) => input);
const proposalList = (tree: unknown) =>
  find(
    section(tree, 'trace.recap.settings'),
    (n) => n.props['aria-label'] === zh('trace.recap.settings.list'),
  );

describe('the setting comparison', () => {
  it('lists the approved changes after the landings and compares the newest first', async () => {
    withProposals();
    const h = await panel();
    const blocks = nodes(h.value)
      .filter((n) => n.type === 'section')
      .map((n) => n.props['aria-label']);
    expect(blocks.slice(0, 3)).toEqual([
      zh('trace.recap.landings'),
      zh('trace.recap.settings'),
      zh('trace.recap.waiting'),
    ]);
    const list = proposalList(h.value);
    expect(list.props.value).toBe('proposal-gate');
    expect(
      nodes(list)
        .filter((n) => n.props.value !== undefined && n !== list)
        .map((n) => text(n)),
    ).toEqual([
      expect.stringMatching(
        new RegExp(`^${zh('trace.recap.setting.gate')}Run the type check before tests`),
      ),
      expect.stringMatching(
        new RegExp(`^${zh('trace.recap.setting.extensions')}Turn off the browser`),
      ),
    ]);
    expect(settingCalls('project.landings.compare')).toEqual([
      { project_id: projectId, proposal_id: 'proposal-gate', count: '10' },
    ]);
    list.props.onValueChange('proposal-extensions');
    h.render();
    await h.flush();
    expect(proposalList(h.value).props.value).toBe('proposal-extensions');
    expect(settingCalls('project.landings.compare').at(-1)).toEqual({
      project_id: projectId,
      proposal_id: 'proposal-extensions',
      count: '10',
    });
  });
});
