import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement, type ReactElement, type ReactNode } from 'react';
import type { ProjectBaseline, ProjectIntro } from '@pantheon/domain';
import { mount, named, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({ board: {} as any }));
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, {
    layoutEffect: true,
    useId: 'overview-id',
  }),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
import { MemoryOverview } from '@/screens/memory/MemoryOverview';
import { OverviewMemory } from '@/screens/memory/OverviewMemory';

const NOW = Date.now();

const languages: ProjectIntro['languages'] = [
  { name: 'TypeScript', lines: 600 },
  { name: 'SQL', lines: 150 },
  { name: 'CSS', lines: 100 },
  { name: 'Shell', lines: 50 },
  { name: 'YAML', lines: 40 },
  { name: 'Markdown', lines: 30 },
  { name: 'other', lines: 30 },
];

const typeName = (n: ReactElement<any>) =>
  typeof n.type === 'function' ? (n.type as { name: string }).name : null;

const confirmed = {
  id: 'baseline-1',
  revision: 2,
  project_id: 'refunds',
  state: 'confirmed',
  facts_id: 'facts-1',
  dropped: 0,
  created_at: 0,
  result: {
    folders: [
      { root: '/work/refunds', gate: [] },
      { root: '/work/refunds-web', gate: [] },
    ],
  },
} as ProjectBaseline;

beforeEach(() => {
  mock.board = {
    board: {
      cursor: 1,
      projects: [{ id: 'refunds', name: 'Refunds', roots: ['/work/refunds'] }],
      sessions: [],
      session_turns: [],
      workspaces: [],
    },
    events: [],
    status: { state: 'live' },
    resync: 0,
    refresh() {},
  };
  const answers: Record<string, unknown> = {
    'project.intro.read': {
      intro: {
        project_id: 'refunds',
        summary: 'Refund service',
        sources: ['file:README.md:3'],
        features: [],
        modules: [],
        languages,
        weeks: [],
        heads: [],
        session_id: 'intro-session',
        written_at: 0,
      },
      behind: 0,
      writing_session_id: null,
    },
    'project.baseline.read': confirmed,
    'project.head': {
      branch: 'main',
      sha: '6e9b7a3f',
      subject: 'Fix refunds',
      committed_at: NOW - 60_000,
    },
  };
  vi.stubGlobal('window', {
    pantheon: {
      query: vi.fn(async (method: string) => ({ ok: true, value: answers[method] })),
      command: vi.fn(),
    },
    addEventListener() {},
    removeEventListener() {},
  });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('memory overview', () => {
  it('stacks the project profile, the memory panel and the introduction in that order', async () => {
    const memory = createElement('section', { 'aria-label': 'memory panel' });
    let hold!: (held: boolean) => void;
    const h = mount(() =>
      MemoryOverview({ projectId: 'refunds', memory: (onHold) => ((hold = onHold), memory) }),
    );
    await h.flush();
    hold(false);
    h.render();
    const page = (h.value.props.children as ReactNode[]).filter(Boolean)[0] as ReactElement<any>;
    const blocks = (page.props.children as ReactNode[]).flat() as ReactElement<any>[];
    expect(blocks.map((n) => typeName(n) ?? n.props['aria-label'])).toEqual([
      'ProjectProfile',
      'memory panel',
      'IntroView',
    ]);
    const shown = blocks[0]!.props;
    expect(shown).toMatchObject({
      id: 'refunds',
      name: 'Refunds',
      summary: 'Refund service',
      sources: ['file:README.md:3'],
      base: '/work/refunds',
      branch: 'main',
      committedAt: NOW - 60_000,
      languages,
    });
    expect(blocks[2]!.props.projectId).toBe('refunds');
  });
});

describe('memory overview first draw', () => {
  // Each read waits until the test answers it; the query cache outlives a test, so each uses its own project.
  let answer: (name: string, value: unknown) => Promise<void>;
  beforeEach(() => {
    const waits = new Map<string, (result: unknown) => void>();
    const wait = (name: string) => new Promise((resolve) => waits.set(name, resolve));
    vi.stubGlobal('window', {
      pantheon: {
        query: vi.fn((method: string, params: Record<string, string>) =>
          wait(params.state ? `${method}:${params.state}` : method),
        ),
        command: vi.fn((c: { type: string }) => wait(c.type)),
      },
      addEventListener() {},
      removeEventListener() {},
    });
    answer = async (name, value) => {
      waits.get(name)!({ ok: true, value });
      await Promise.resolve();
    };
  });
  const directory = {
    epoch: 1,
    records: [],
    signature: 's'.repeat(64),
    total: 0,
    index_pending: 0,
    facets: { tags: [] },
    budget: { used_bytes: 0, limit_bytes: 12000 },
    counts: { active: 0, draft: 0, archived: 0 },
    jobs: [],
    sessions: [],
    document_ready: false,
  };
  const context = { bytes: 10, items: [], omitted: 0 };

  it('turns a confirm refused for space into the refused card, and a conflict into the sources one', async () => {
    const draft = { id: 'draft-1', kind: 'decision', key: 'retention', revision: 1, created_at: 0 };
    const h = mount(() => OverviewMemory({ projectId: 'ledger-budget', onHold() {} }));
    await h.flush();
    await answer('memory.read', directory);
    await answer('memory.context', context);
    await answer('memory.recent', { items: [] });
    await answer('memory.read:draft', { ...directory, records: [draft] });
    await h.flush();
    await answer('memory.history', {
      items: [{ ...draft, state: 'draft', title: 'Keep keys', text: 'Keep keys', based_on: 's' }],
    });
    await h.flush();
    const view = () => named(h.value, 'OverviewMemoryView').props;
    const card = () => view().data.pending[0];
    const refusal = {
      used_bytes: 12486,
      limit_bytes: 12000,
      largest_records: [{ id: 'big', title: 'Verify callbacks', bytes: 2140 }],
    };
    const stillDraft = {
      ...draft,
      state: 'draft',
      title: 'Keep keys',
      text: 'Keep keys',
      based_on: 's',
    };
    const fail = (code: string, details?: unknown) =>
      ((window as any).pantheon.command = vi.fn(async (c: { type: string }) =>
        c.type === 'memory.history'
          ? { ok: true, value: { items: [stillDraft] } }
          : { ok: false, error: { code, message: code, ...(details ? { details } : {}) } },
      ));
    fail('memory_budget_exceeded', refusal);
    view().actions.onCommit(card().item);
    await h.flush();
    expect(card()).toMatchObject({ overBudget: refusal, rejected: false, busy: false });
    fail('revision_conflict');
    view().actions.onCommit(card().item);
    await h.flush();
    expect(card().rejected).toBe(true);
    expect(card().overBudget).toBeUndefined();
  });
});
