import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import type { NeedsYouItem } from '@pantheon/domain';
import type { BridgeResult, RuntimeStatus, WorkbenchSession } from '@pantheon/protocol';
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
import { TrayPopover } from '@/shell/TrayPopover';
import { zh } from './i18n-setup.js';

const WAITING = zh('trayPopover.waiting.title');

const NOW = Date.parse('2026-11-13T10:42:00.000Z');
const MINUTE = 60_000;

function approval(id: string, over: Partial<NeedsYouItem> = {}): NeedsYouItem {
  return {
    source: { table: 'approvals', id, revision: 3 },
    kind: 'permission',
    project_id: 'alpha',
    session_id: 'session-a',
    status: 'pending',
    created_at: NOW - 18 * MINUTE,
    reason: 'permission_requested',
    decision: 'permission',
    actions: [{ command: 'approval.respond', allowed: true }],
    binding: { action: 'Bash', input_summary: 'pnpm db:migrate --env staging' },
    ...over,
  };
}

const question = approval('q-1', {
  project_id: 'beta',
  session_id: 'lead-1',
  created_at: NOW - 6 * MINUTE,
  binding: { action: 'AskUserQuestion' },
  questions: [{ question: 'Split the partial refund?', header: 'API', options: [] }] as never,
});

const failedSession: NeedsYouItem = {
  source: { table: 'sessions', id: 'session-b', revision: 1 },
  kind: 'session.failed',
  project_id: 'alpha',
  status: 'failed',
  created_at: NOW - MINUTE,
  reason: 'session_failed',
  decision: 'other',
  actions: [],
};

const status = (over: Partial<RuntimeStatus> = {}): RuntimeStatus =>
  ({
    runtime: 'claude',
    enabled: true,
    installed: true,
    auth: { state: 'logged_in' },
    ...over,
  }) as RuntimeStatus;

let needs: NeedsYouItem[];
let lists: Record<string, WorkbenchSession[]>;
let statuses: RuntimeStatus[];
let bridge: Record<string, any>;
let observers: { callback: () => void; target: unknown; disconnected: boolean }[];
let frames: (() => void)[];

const ok = (value: unknown): BridgeResult<unknown> => ({ ok: true, value });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval'] });
  needs = [];
  lists = { alpha: [], beta: [] };
  statuses = [status()];
  observers = [];
  frames = [];
  mock.board = {
    board: {
      cursor: 1,
      projects: [
        { id: 'alpha', name: 'Payments', roots: ['/work/alpha'] },
        { id: 'beta', name: 'Refunds', roots: ['/work/beta'] },
      ],
      sessions: [
        { id: 'session-a', project_id: 'alpha', title: 'Callback signatures', state: 'open' },
        { id: 'lead-1', project_id: 'beta', title: 'lead', state: 'running' },
        { id: 'session-c', project_id: 'beta', title: 'Idempotent refunds', state: 'running' },
      ],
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
      if (method === 'runtime.status') return ok(statuses);
      return { ok: false, error: { code: 'unknown_route', message: method } };
    }),
    command: vi.fn(async () => ok(null)),
    setPopoverHeight: vi.fn(async () => {}),
    revealMain: vi.fn(async () => {}),
    showInMainWindow: vi.fn(async () => ok(null)),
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
  vi.stubGlobal(
    'ResizeObserver',
    class {
      entry: { callback: () => void; target: unknown; disconnected: boolean };
      constructor(callback: () => void) {
        this.entry = { callback, target: null, disconnected: false };
        observers.push(this.entry);
      }
      observe(target: unknown) {
        this.entry.target = target;
        this.entry.callback();
      }
      disconnect() {
        this.entry.disconnected = true;
      }
    },
  );
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function popover() {
  const h = mount(() => TrayPopover());
  await h.flush();
  await h.flush();
  return h;
}

/** The group headed by title: its count and its rows' text. */
function group(tree: ReactElement, title: string) {
  const section = find(
    tree,
    (n) =>
      n.type === 'section' &&
      nodes(n.props.children).some(
        (h) => h.type === 'h2' && text(h.props.children).startsWith(title),
      ),
  );
  const head = find(section, (n) => n.type === 'h2');
  return {
    section,
    count: text(find(head, (n) => n.props.className === 'tp-n')),
  };
}
const button = (tree: ReactElement, label: string) =>
  find(tree, (n) => n.type === 'button' && text(n.props.children).includes(label));

describe('tray popover waiting group', () => {
  it('counts only approvals and questions across every project', async () => {
    needs = [approval('ap-1'), question, failedSession];
    const tree = (await popover()).value;
    expect(bridge.query).toHaveBeenCalledWith('needs_you.list', undefined);
    const waiting = group(tree, WAITING);
    expect(waiting.count).toBe('2');
    const body = text(waiting.section);
    expect(body).toContain('Callback signatures');
    expect(body).toContain('18 分');
    expect(body).toContain('pnpm db:migrate --env staging');
    expect(body).toContain('Split the partial refund?');
    expect(body).not.toContain(zh('data.reason.sessionFailed'));
  });

  it('allows a request in place and drops it once answered', async () => {
    needs = [approval('ap-1'), approval('ap-2', { session_id: 'session-a' })];
    const h = await popover();
    const first = nodes(group(h.value, WAITING).section).filter(
      (n) => n.props.className === 'tp-ask',
    )[0]!;
    button(first, zh('trayPopover.waiting.allow')).props.onClick();
    await h.flush();
    expect(bridge.command).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'approval.respond',
        input: { approval_id: 'ap-1', decision: 'approve' },
        expected_revision: 3,
      }),
    );
    const left = nodes(group(h.value, WAITING).section).filter(
      (n) => n.props.className === 'tp-ask',
    );
    expect(left.map((n) => n.key)).toEqual(['ap-2']);
    expect(group(h.value, WAITING).count).toBe('1');
  });

  it('opens a request and a question in the main window', async () => {
    needs = [approval('ap-1'), question];
    const tree = (await popover()).value;
    const waiting = group(tree, WAITING).section;
    button(
      find(waiting, (n) => n.props.className === 'tp-ask'),
      zh('trayPopover.open'),
    ).props.onClick();
    expect(bridge.showInMainWindow).toHaveBeenCalledWith({
      project_id: 'alpha',
      session_id: 'session-a',
    });
    const asked = button(waiting, 'Split the partial refund?');
    expect(text(asked.props.children)).toContain('lead');
    expect(text(asked.props.children)).not.toContain(zh('data.reason.permissionRequested'));
    asked.props.onClick();
    expect(bridge.showInMainWindow).toHaveBeenLastCalledWith({
      project_id: 'beta',
      session_id: 'lead-1',
    });
  });
});

describe('tray popover actions and size', () => {
  it('starts a new session and opens Pantheon through the main window', async () => {
    const tree = (await popover()).value;
    button(tree, zh('trayPopover.newSession')).props.onClick();
    expect(bridge.revealMain).toHaveBeenCalledWith('new-session');
    button(tree, zh('trayPopover.openPantheon')).props.onClick();
    expect(bridge.revealMain).toHaveBeenLastCalledWith();
  });
});
