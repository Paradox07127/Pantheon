import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({ board: {} as any, shell: {} as any }));
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({
  useShell: Object.assign((selector?: any) => (selector ? selector(mock.shell) : mock.shell), {
    getState: () => mock.shell,
    setState: (patch: object) => Object.assign(mock.shell, patch),
  }),
}));
const runCommand = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]): Promise<any> => ({ ok: true, value: { id: 'personal-1' } })),
);
vi.mock('@/data/commands', () => ({ runCommand }));
const toast = vi.hoisted(() => vi.fn());
vi.mock('@/components/Toast', async (actual) => ({ ...(await actual<object>()), toast }));
import { currentProject } from '@/data/current-project';
import { visibleProjects } from '@/data/projects';

const HOME = { id: 'home', revision: 1, name: 'Personal', roots: [], kind: 'personal' as const };
const ALPHA = { id: 'alpha', revision: 1, name: 'Alpha', roots: ['/work/alpha'] };
beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {} });
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('document', { hasFocus: () => false, visibilityState: 'hidden' });
  vi.stubGlobal('navigator', { userAgent: 'Macintosh' });
  mock.board = {
    board: { sessions: [], session_turns: [], projects: [ALPHA, HOME], workspaces: [], cursor: 1 },
    events: [],
    status: { state: 'live' },
    refresh() {},
  };
  mock.shell = {
    screen: 'sessions',
    sessionId: null,
    sessionGroup: null,
    renaming: null,
    openSession: vi.fn(),
  };
  runCommand.mockClear();
  toast.mockClear();
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('the personal agent’s home project', () => {
  it('is left out of the visible projects, as a removed project is', () => {
    const listed: { id: string; removed_at?: number; kind?: 'personal' }[] = [
      ALPHA,
      HOME,
      { ...ALPHA, id: 'old', removed_at: 5 },
    ];
    expect(visibleProjects(listed).map((p) => p.id)).toEqual(['alpha']);
  });

  it('leaves the only real project the current one', () => {
    expect(currentProject(mock.board.board, null)?.id).toBe('alpha');
  });
});
