import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { ProjectBaseline, ProjectIntro } from '@pantheon/domain';
import { find, mount, nodes, text, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({ board: {} as any }));
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, {
    layoutEffect: true,
    useId: ':intro-id:',
  }),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
import { IntroView, SourceRef } from '@/screens/memory/IntroView';
import { zh } from './i18n-setup.js';

const NOW = Date.now();

const intro = (extra: Partial<ProjectIntro> = {}): ProjectIntro => ({
  project_id: 'refunds',
  summary: 'Refund service with a back office for operators',
  sources: ['file:README.md:3'],
  features: [
    {
      title: 'Full and partial refunds',
      text: 'Routes by channel.',
      sources: ['file:src/a.ts:18', 'file:src/a2.ts'],
    },
    { title: 'Signed callbacks', text: 'Verifies signatures.', sources: ['file:src/b.ts:44'] },
  ],
  modules: [
    {
      path: 'web',
      role: 'Operator back office',
      entry: 'web/main.tsx',
      lines: 3610,
      commits_30d: 14,
    },
    { path: 'src', role: 'API server', entry: 'src/server.ts', lines: 6820, commits_30d: 46 },
    { path: 'scripts', role: 'Release scripts', lines: 260, commits_30d: 0 },
  ],
  architecture: {
    nodes: [
      { id: 'web', label: 'Back office', group: 'frontend' },
      { id: 'api', label: 'API' },
    ],
    edges: [{ from: 'web', to: 'api' }],
  },
  body: '## Layout',
  languages: [{ name: 'TypeScript', lines: 600 }],
  weeks: [9, 14, 11, 22, 17, 25, 19, 12],
  heads: [{ root: '/work/refunds', sha: '6e9b7a3f00112233' }],
  session_id: 'intro-session',
  written_at: NOW,
  ...extra,
});

const confirmed = {
  id: 'baseline-1',
  revision: 2,
  project_id: 'refunds',
  state: 'confirmed',
  facts_id: 'facts-1',
  dropped: 0,
  created_at: NOW,
  result: {
    folders: [
      {
        root: '/work/refunds',
        setup: { argv: ['pnpm', 'install'], sources: ['file:package.json:5'] },
        gate: [
          { name: 'test', argv: ['pnpm', 'test'], sources: ['file:package.json:11'] },
          { name: 'lint', argv: ['pnpm', 'lint'], sources: [] },
        ],
      },
    ],
  },
} as ProjectBaseline;

let answers: Record<string, unknown>;
let keys: ((e: unknown) => void)[];
beforeEach(() => {
  mock.board = {
    board: {
      cursor: 1,
      projects: [{ id: 'refunds', name: 'Refunds', roots: ['/work/refunds', '/work/web'] }],
      project_briefs: [
        {
          id: 'refunds',
          revision: 1,
          project_id: 'refunds',
          goal: 'Ship refunds v2',
          goals: ['Every refund runs once', 'Every callback is verified'],
          non_goals: ['No checkout'],
          created_at: NOW,
          updated_by: 'user',
        },
      ],
      sessions: [],
      session_turns: [],
      workspaces: [],
    },
    events: [],
    status: { state: 'live' },
    resync: 0,
    refresh() {},
  };
  answers = {
    'project.intro.read': { intro: intro(), behind: 0, writing_session_id: null },
    'project.baseline.read': confirmed,
  };
  keys = [];
  vi.stubGlobal('window', {
    pantheon: {
      query: vi.fn(async (method: string) => ({ ok: true, value: answers[method] })),
      command: vi.fn(async () => ({ ok: true, value: { session_id: 'intro-2' } })),
    },
    addEventListener: (type: string, listener: (e: unknown) => void) => {
      if (type === 'keydown') keys.push(listener);
    },
    removeEventListener: (type: string, listener: (e: unknown) => void) => {
      if (type === 'keydown') keys.splice(keys.indexOf(listener), 1);
    },
  });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

async function mountIntro() {
  const h = mount(() => IntroView({ projectId: 'refunds' }));
  await h.flush();
  return h;
}

const typeName = (n: ReactElement<any>) =>
  typeof n.type === 'function' ? (n.type as { name: string }).name : null;
const byClass = (tree: ReactNode, name: string) =>
  nodes(tree).filter((n) => n.props.className === name);

describe('project introduction head', () => {
  it('titles the section and states who surveyed it when, the commit and a zero lag', async () => {
    mock.board.board.sessions = [{ id: 'intro-session', runtime: 'claude' }];
    const h = await mountIntro();
    const head = find(h.value, (n) => n.props.className === 'in-hd');
    expect(text(find(head, (n) => n.type === 'h2'))).toBe(zh('memory.intro.title'));
    const time = new Intl.DateTimeFormat('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(NOW);
    expect(text(head)).toContain(`Claude 摸底于 今天 ${time}`);
    expect(text(head)).toContain('6e9b7a3');
    expect(text(head)).toContain('落后 0 个提交');
  });
});

describe('project introduction body', () => {
  it('lists each feature on one row with its first source, beside the goals and non-goals', async () => {
    const h = await mountIntro();
    const rows = byClass(h.value, 'in-ft');
    expect(rows.map((row) => text(row))).toEqual([
      'Full and partial refundsRoutes by channel.',
      'Signed callbacksVerifies signatures.',
    ]);
    expect(rows.map((row) => find(row, (n) => typeName(n) === 'SourceRef').props)).toEqual([
      { source: 'file:src/a.ts:18', base: '/work/refunds', className: 'in-ref' },
      { source: 'file:src/b.ts:44', base: '/work/refunds', className: 'in-ref' },
    ]);
    expect(byClass(h.value, 'in-gl').map((row) => text(row))).toEqual([
      'Every refund runs once',
      'Every callback is verified',
      'No checkout',
    ]);
    const columns = find(h.value, (n) => n.props.className === 'in-fg');
    expect(text(columns)).toContain(zh('memory.intro.goals'));
    expect(text(columns)).toContain(zh('memory.intro.nonGoals'));
  });
});

describe('source reference', () => {
  const mountRef = (source: string) =>
    mount(() => SourceRef({ source, base: '/work/refunds', className: 'in-ref' }));

  it('opens a file in the editor at its line, and says why when it cannot', async () => {
    const openFile = vi.fn(async () => ({
      ok: false,
      error: { code: 'file_not_found', message: 'src/a.ts is not a file' },
    }));
    (window as any).pantheon.openFile = openFile;
    const h = mountRef('file:src/a.ts:18');
    const button = find(h.value, (n) => n.type === 'button');
    expect(button.props.className).toBe('chip mono in-ref');
    expect(text(button)).toBe('src/a.ts:18');
    button.props.onClick();
    await h.flush();
    expect(openFile).toHaveBeenCalledWith({ path: 'src/a.ts', line: 18, base: '/work/refunds' });
    expect(text(find(h.value, (n) => n.props.role === 'alert'))).toBe(
      zh('components.markdown.fileNotFound'),
    );
    openFile.mockResolvedValueOnce({ ok: true, value: null } as any);
    find(h.value, (n) => n.type === 'button').props.onClick();
    await h.flush();
    expect(nodes(h.value).some((n) => n.props.role === 'alert')).toBe(false);
  });
});
