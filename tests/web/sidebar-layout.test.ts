import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import type { WorkbenchSession } from '@pantheon/protocol';
import { HookHost, mount as host, nodes, text, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({ board: {} as any, shell: {} as any }));
const store = vi.hoisted(
  () => (state: () => any) =>
    Object.assign((selector?: any) => (selector ? selector(state()) : state()), {
      getState: state,
      setState: (patch: object) => Object.assign(state(), patch),
    }),
);
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({ useShell: store(() => mock.shell) }));
import { Sidebar } from '@/components/Sidebar';
import './i18n-setup.js';

const session = (
  id: string,
  state: WorkbenchSession['state'],
  extra: Partial<WorkbenchSession> = {},
): WorkbenchSession => ({
  id,
  created_at: '2026-01-01T00:00:00.000Z',
  title: `title of ${id}`,
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: `workspace-${id}`,
  workspace_kind: 'linked_worktree',
  state,
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-01-01T00:00:00.000Z',
  changes: null,
  merge: null,
  ...extra,
});

beforeEach(() => {
  mock.board = { board: null, events: [], status: { state: 'live' } };
  mock.shell = { screen: 'board', sessionId: null, sessionGroup: null, openSession: vi.fn() };
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('navigator', { userAgent: 'Macintosh' });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

function mount(list: WorkbenchSession[], collapsed = false, attention: number | null = 0) {
  return host(() =>
    Sidebar({
      layout: {
        collapsed,
        width: 264,
        resize: () => {},
        commit: () => {},
        reset: () => {},
        toggle: () => {},
      },
      projects: [{ id: 'alpha', name: 'Alpha', roots: [] }],
      currentProjectId: 'alpha',
      onChooseProject: () => {},
      list: { data: list, loading: false, error: null, reload() {} } as any,
      allNeeds: (attention === null
        ? { items: null, error: 'read failed' }
        : {
            items: Array.from({ length: attention }, () => ({ project_id: 'alpha' })),
            error: null,
          }) as any,
    }),
  );
}

const isFn = (n: ReactElement<any>, name: string) =>
  typeof n.type === 'function' && n.type.name === name;

const LIST = [
  session('waiting', 'waiting', { waiting: 1 }),
  session('running', 'running'),
  session('ready', 'ready'),
];

const rows = (h: HookHost<any>) =>
  nodes(h.value)
    .filter((n) => isFn(n, 'SessionListRow'))
    .map((n) => n.props.session.id);
const waitButton = (h: HookHost<any>) =>
  nodes(h.value).find((n) => n.type === 'button' && n.props.className === 'sb-wait');

describe('sidebar layout', () => {
  it('lists a confirmed baseline session and an open session among the open sessions', () => {
    const h = mount([
      session('baseline', 'done', { title: '', workspace_id: null, baseline_started_at: 1 }),
      session('lead', 'starting', { title: 'Baseline plan' }),
      session('merged', 'merged'),
    ]);
    expect(rows(h)).toEqual(['baseline', 'lead']);
  });

  it('presses the needs-you count to list only the sessions that need you', () => {
    const h = mount(LIST);
    const button = waitButton(h)!;
    expect(button.props['aria-pressed']).toBe(false);
    expect(button.props['aria-label']).toBe('只看等你的 1 个会话');
    expect(text(button.props.children)).toBe('1');
    expect(rows(h)).toEqual(['waiting', 'running', 'ready']);
    button.props.onClick();
    h.render();
    expect(waitButton(h)!.props['aria-pressed']).toBe(true);
    expect(rows(h)).toEqual(['waiting']);
    expect(mock.shell.openSession).toHaveBeenCalledWith('waiting');
  });
});
