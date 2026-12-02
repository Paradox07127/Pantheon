import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import type { NeedsYouItem } from '@pantheon/domain';
import type { BridgeResult, WorkbenchSession } from '@pantheon/protocol';
import { zh } from './i18n-setup.js';
import { find, mount, nodes, text, unmountAll } from './web-hook-host.js';

const mock = vi.hoisted(() => ({ board: {} as any, shell: { theme: 'light' } as any }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({
  useShell: Object.assign((selector: any) => selector(mock.shell), {
    getState: () => mock.shell,
  }),
  resolveTheme: (theme: string, dark: boolean) =>
    theme === 'system' ? (dark ? 'dark' : 'light') : theme,
}));
import { StateGlyph } from '@/components/SessionStateIcon';
import { MiniWindow } from '@/shell/MiniWindow';

const NOW = Date.parse('2026-11-13T10:42:00.000Z');
const MINUTE = 60_000;
const ago = (minutes: number) => new Date(NOW - minutes * MINUTE).toISOString();

function approval(id: string, over: Partial<NeedsYouItem> = {}): NeedsYouItem {
  return {
    source: { table: 'approvals', id, revision: 3 },
    kind: 'permission',
    project_id: 'alpha',
    session_id: 'session-a',
    status: 'pending',
    created_at: NOW - 5 * MINUTE,
    reason: 'permission_requested',
    decision: 'permission',
    actions: [{ command: 'approval.respond', allowed: true }],
    binding: { action: 'Bash', input_summary: 'pnpm db:migrate --env staging' },
    ...over,
  };
}

const question = approval('q-1', {
  project_id: 'beta',
  session_id: 'session-q',
  created_at: NOW - 40 * MINUTE,
  binding: { action: 'AskUserQuestion' },
  questions: [{} as never],
});

function listed(id: string, over: Partial<WorkbenchSession> = {}): WorkbenchSession {
  return {
    id,
    created_at: '2026-11-13T09:00:00.000Z',
    title: id,
    runtime: 'claude',
    model: null,
    effort: null,
    permission_mode: 'ask',
    workspace_id: `ws-${id}`,
    workspace_kind: 'linked_worktree',
    state: 'idle',
    waiting: 0,
    reconciling: false,
    stopping: false,
    last_activity_at: ago(30),
    changes: null,
    merge: null,
    ...over,
  };
}

let needs: NeedsYouItem[];
let lists: Record<string, WorkbenchSession[]>;
let bridge: Record<string, any>;
let frames: (() => void)[];

const ok = (value: unknown): BridgeResult<unknown> => ({ ok: true, value });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval'] });
  needs = [];
  lists = { alpha: [], beta: [] };
  frames = [];
  mock.board = {
    board: {
      cursor: 1,
      projects: [
        { id: 'alpha', name: 'Payments', roots: ['/work/alpha'] },
        { id: 'beta', name: 'Refunds', roots: ['/work/beta'] },
      ],
      sessions: [{ id: 'session-a', project_id: 'alpha', title: 'Callback signatures' }],
      session_turns: [],
      workspaces: [],
    },
    events: [],
    status: { state: 'live' },
    resync: 0,
    start: vi.fn(),
    stop: vi.fn(),
    refresh: vi.fn(),
  };
  bridge = {
    query: vi.fn(async (method: string, params?: Record<string, string>) => {
      if (method === 'needs_you.list') return ok({ items: needs });
      if (method === 'session.list') return ok(lists[params!.project_id!] ?? []);
      return { ok: false, error: { code: 'unknown_route', message: method } };
    }),
    command: vi.fn(async () => ok(null)),
    revealMain: vi.fn(async () => {}),
    showInMainWindow: vi.fn(async () => ok(null)),
    setMiniWindow: vi.fn(async () => ok(null)),
    miniWindowShown: vi.fn(async () => ok(true)),
    ready: vi.fn(),
  };
  vi.stubGlobal('window', {
    pantheon: bridge,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  vi.stubGlobal('document', {
    documentElement: { classList: { toggle: vi.fn() } },
    hasFocus: () => true,
  });
  vi.stubGlobal('navigator', { userAgent: 'Macintosh' });
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => frames.push(run));
  vi.stubGlobal('cancelAnimationFrame', () => {});
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function bar() {
  const h = mount(() => MiniWindow());
  await h.flush();
  await h.flush();
  return h;
}

const buttons = (tree: ReactElement) => nodes(tree).filter((n) => n.type === 'button');
const button = (tree: ReactElement, label: string) =>
  find(tree, (n) => n.type === 'button' && text(n.props.children).includes(label));
const title = (tree: ReactElement) => text(find(tree, (n) => n.props.className === 'mw-nm'));
const has = (tree: ReactElement, className: string) =>
  nodes(tree).some((n) => n.props.className === className);

describe('mini window picks one thing to show', () => {
  it('shows the longest-waiting request it can answer in place, with allow and deny', async () => {
    needs = [
      approval('ap-new', { created_at: NOW - 2 * MINUTE, session_id: 'session-n' }),
      approval('ap-old', { created_at: NOW - 18 * MINUTE }),
      approval('ap-locked', {
        created_at: NOW - 30 * MINUTE,
        actions: [{ command: 'approval.respond', allowed: false }],
      }),
      approval('ap-asks', { created_at: NOW - 31 * MINUTE, questions: [{} as never] }),
      question,
    ];
    lists = { alpha: [listed('session-r', { state: 'running', last_activity_at: ago(1) })] };
    const tree = (await bar()).value;
    expect(title(tree)).toBe('Callback signatures');
    expect(find(tree, (n) => n.type === StateGlyph).props.name).toBe('approval');
    expect(buttons(tree).map((n) => text(n.props.children) || n.props['aria-label'])).toEqual([
      zh('shell.miniWindow.allow'),
      zh('shell.miniWindow.deny'),
      zh('shell.miniWindow.expand'),
    ]);
    expect(has(tree, 'mw-wait')).toBe(false);
  });
});

describe('mini window actions', () => {
  it('allows the request and moves on to what comes next', async () => {
    needs = [approval('ap-1', { created_at: NOW - 9 * MINUTE }), approval('ap-2')];
    const h = await bar();
    button(h.value, zh('shell.miniWindow.allow')).props.onClick();
    await h.flush();
    expect(bridge.command).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'approval.respond',
        input: { approval_id: 'ap-1', decision: 'approve' },
        expected_revision: 3,
      }),
    );
    button(h.value, zh('shell.miniWindow.deny')).props.onClick();
    await h.flush();
    expect(bridge.command).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'approval.respond',
        input: { approval_id: 'ap-2', decision: 'reject' },
      }),
    );
    expect(title(h.value)).toBe('Payments');
  });
});
