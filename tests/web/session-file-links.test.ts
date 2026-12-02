import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { find, mount, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({
  contexts: new Map<unknown, unknown>(),
  toasts: [] as unknown[],
  openSession: (() => {}) as (...args: unknown[]) => void,
  board: {
    board: {
      sessions: [
        { id: 'session-a', project_id: 'project-a', workspace_id: 'workspace-a', runtime: 'codex' },
      ],
      workspaces: [{ id: 'workspace-a', path: '/work/tree' }],
      projects: [{ id: 'project-a', roots: ['/work/project'] }],
    },
    events: [],
    status: { state: 'live' },
    resync: 0,
  } as any,
}));
vi.mock('react', async (actual) => ({
  ...(await (await import('./web-hook-host.js')).reactMock(actual, { useId: 'md' })),
  useContext: (context: any) =>
    mock.contexts.has(context) ? mock.contexts.get(context) : context._currentValue,
}));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({
  useShell: Object.assign((selector: any) => selector({}), {
    getState: () => ({ openSession: mock.openSession }),
  }),
}));
vi.mock('@/components/Toast', async (actual) => ({
  ...(await actual<object>()),
  toast: (options: unknown) => {
    mock.toasts.push(options);
    return '';
  },
}));
import { Markdown } from '@/components/Markdown';
import { workspaceFile } from '@/data/tool-calls';

afterEach(() => {
  unmountAll();
  mock.contexts.clear();
  mock.toasts = [];
  vi.unstubAllGlobals();
});

/** The anchor a Markdown link draws, with its opener's hooks run. */
function link(markdown: string, href: string) {
  const tree = mount(() => (Markdown as any).type({ text: markdown })).value;
  const anchor = find(tree, (n) => n.props.href === href && typeof n.type === 'function');
  const opener = (anchor.type as any)(anchor.props) as ReactElement<any>;
  const h = mount(() => (opener.type as any)(opener.props));
  return find(h.value, (n) => n.type === 'a');
}
const click = (modifier = false) => ({
  preventDefault: vi.fn(),
  metaKey: modifier,
  ctrlKey: false,
});

describe('file links in the conversation', () => {
  it('opens a Markdown file link in the editor', () => {
    const openFile = vi.fn(async () => ({ ok: true, value: null }));
    vi.stubGlobal('window', { pantheon: { openFile } });
    link('see [the chart](out/chart.png)', 'out/chart.png').props.onClick(click());
    expect(openFile).toHaveBeenCalledWith({ path: 'out/chart.png' });
  });

  it('names a linked file by its path in the worktree, and nothing outside it', () => {
    const bases = ['/work/tree', '/work/project'];
    expect(workspaceFile('/work/tree/out/chart.png', bases)).toBe('out/chart.png');
    expect(workspaceFile('file:///work/tree/docs/a.md', bases)).toBe('docs/a.md');
    expect(workspaceFile('./src/main.ts', bases)).toBe('src/main.ts');
    expect(workspaceFile('src/main.ts', bases)).toBe('src/main.ts');
    expect(workspaceFile('/work/project/a.ts', bases)).toBeNull();
    expect(workspaceFile('../outside.ts', bases)).toBeNull();
    expect(workspaceFile('src/a.ts', [])).toBeNull();
  });
});
