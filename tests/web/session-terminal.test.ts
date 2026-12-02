import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { Session } from '@pantheon/domain';
import type { Command, TerminalFrame, WorkbenchSession } from '@pantheon/protocol';
import { HookHost, find, nodes, text } from './web-hook-host.js';
const mock = vi.hoisted(() => ({ board: {} as any, shell: {} as any }));
// A stand-in for xterm: records what is written and hands out its listeners.
const xt = vi.hoisted(() => ({ made: [] as any[] }));
vi.mock('@/data/project-defaults', async (actual) => ({
  ...(await actual<object>()),
  useProjectDefaults: () => ({ data: null, loading: false, error: null, reload() {} }),
  useLastProjectDefaults: () => null,
}));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/@xterm/xterm', () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    written: unknown[] = [];
    typed?: (data: string) => void;
    opened?: unknown;
    disposed = false;
    constructor(public options: Record<string, unknown>) {
      xt.made.push(this);
    }
    loadAddon() {}
    open(element: unknown) {
      this.opened = element;
    }
    write(data: unknown) {
      this.written.push(data);
    }
    onData(listener: (data: string) => void) {
      this.typed = listener;
      return { dispose() {} };
    }
    dispose() {
      this.disposed = true;
    }
  },
}));
vi.mock('../../apps/web/node_modules/@xterm/addon-fit', () => ({
  FitAddon: class {
    fit() {}
  },
}));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({
  useShell: Object.assign((selector?: any) => (selector ? selector(mock.shell) : mock.shell), {
    getState: () => mock.shell,
  }),
}));
vi.mock('@/data/feedback', async (actual) => ({
  ...(await actual<object>()),
  useFeedback: (selector: any) => selector({ items: {} }),
}));
import { DEFAULT_LOOK, setAppearance, setLook } from '@/data/layout';
import { TerminalPanel } from '@/screens/sessions/TerminalPanel';
import { SessionHeader } from '@/screens/sessions/SessionsScreen';
import { zh } from './i18n-setup.js';

let bridge: Record<string, ReturnType<typeof vi.fn>>;
let stored: Map<string, string>;
let observed: (() => void)[];
let streams: { terminal_id: string; listener: (frame: TerminalFrame) => void; end: () => void }[];
let terminals: number;
const hosts: HookHost<any>[] = [];
const box = { name: 'terminal box' };
// Gives every ref in the tree an element before the effects run.
function mount<T>(body: () => T) {
  const h = new HookHost(body, (tree) => {
    for (const node of nodes(tree as ReactNode))
      if (node.props.ref && typeof node.props.ref === 'object') node.props.ref.current ??= box;
  });
  hosts.push(h);
  h.render();
  return h;
}

beforeEach(() => {
  xt.made.splice(0);
  observed = [];
  streams = [];
  terminals = 0;
  mock.board = {
    board: { sessions: [], session_turns: [], projects: [], workspaces: [], cursor: 1 },
    events: [],
    status: { state: 'live' },
    cursor: 1,
    resync: 0,
    refresh() {},
  };
  mock.shell = {
    sessionId: 'session-a',
    sessionGroup: null,
    sessionTab: null,
    sessionOpened: 1,
    followed: null,
    openSettings() {},
    openSession: vi.fn(),
    followFirstSession() {},
    follow() {},
  };
  bridge = {
    command: vi.fn(async (command: Command) =>
      command.type === 'terminal.open'
        ? { ok: true, value: { terminal_id: `terminal-${++terminals}` } }
        : { ok: true, value: null },
    ),
    query: vi.fn(async () => ({ ok: true, value: null })),
    terminalSubscribe: vi.fn((terminal_id: string, listener: (frame: TerminalFrame) => void) => {
      const end = vi.fn();
      streams.push({ terminal_id, listener, end });
      return end;
    }),
  };
  stored = new Map();
  vi.stubGlobal('window', {
    innerWidth: 1400,
    innerHeight: 900,
    pantheon: bridge,
    addEventListener() {},
    removeEventListener() {},
  });
  vi.stubGlobal('navigator', { userAgent: 'Macintosh', clipboard: { writeText: vi.fn() } });
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  });
  vi.stubGlobal('document', { documentElement: {} });
  vi.stubGlobal('getComputedStyle', () => ({
    getPropertyValue: (name: string) => `token(${name})`,
  }));
  vi.stubGlobal(
    'MutationObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        observed.push(callback);
      }
      observe() {}
      disconnect() {}
    },
  );
  setAppearance({ inspector: 'auto', reading_width: 760 });
});
afterEach(() => {
  hosts.splice(0).forEach((h) => h.unmount());
  setLook(DEFAULT_LOOK);
  vi.unstubAllGlobals();
});

const sent = (type: string) =>
  bridge
    .command!.mock.calls.map(([command]) => command as Command)
    .filter((command) => command.type === type)
    .map((command) => command.input);
const labelled = (tree: ReactNode, label: string) =>
  nodes(tree).find((n) => n.props['aria-label'] === label);
const button = (tree: ReactNode, label: string): ReactElement<any> =>
  find(tree, (n) => n.type === 'button' && (n.props['aria-label'] === label || text(n) === label));

describe('terminal panel', () => {
  let project = 0;
  // The panel makes its xterm once the dynamic import of xterm lands.
  const drawn = (count = 1) => vi.waitFor(() => expect(xt.made).toHaveLength(count));
  const panel = (props: Partial<Parameters<typeof TerminalPanel>[0]> = {}) => {
    const onClose = vi.fn();
    const projectId = `project-${++project}`;
    const h = mount(() =>
      TerminalPanel({
        projectId,
        sessionId: 'session-a',
        onClose,
        ...props,
      }),
    );
    return { h, onClose };
  };

  it('opens a terminal in the session worktree and writes its output into the terminal', async () => {
    const { h } = panel();
    await drawn();
    await h.flush();
    expect(sent('terminal.open')).toEqual([
      { project_id: `project-${project}`, session_id: 'session-a', cols: 80, rows: 24 },
    ]);
    expect(streams.map((s) => s.terminal_id)).toEqual(['terminal-1']);
    expect(xt.made).toHaveLength(1);
    expect(xt.made[0].opened).toBe(box);
    expect(xt.made[0].options.theme).toMatchObject({
      background: 'token(--term)',
      foreground: 'token(--term-tx)',
    });
    const bytes = new Uint8Array([104, 105]);
    streams[0]!.listener({ data: bytes });
    expect(xt.made[0].written).toEqual([bytes]);
  });

  it('sends typed keys and new sizes to the terminal', async () => {
    const { h } = panel();
    await drawn();
    await h.flush();
    xt.made[0].typed('ls\r');
    await h.flush();
    expect(sent('terminal.write')).toEqual([{ terminal_id: 'terminal-1', data: 'ls\r' }]);
    xt.made[0].cols = 120;
    xt.made[0].rows = 30;
    for (const callback of observed) callback();
    expect(sent('terminal.resize')).toEqual([{ terminal_id: 'terminal-1', cols: 120, rows: 30 }]);
  });

  it('shows the exit code with a reopen button that opens a new terminal', async () => {
    const { h } = panel();
    await drawn();
    await h.flush();
    streams[0]!.listener({ exit: 3 });
    h.render();
    expect(text(h.value)).toContain('3');
    button(h.value, zh('sessions.terminal.reopen')).props.onClick();
    h.render();
    await drawn(2);
    await h.flush();
    expect(sent('terminal.open')).toHaveLength(2);
    expect(streams.map((s) => s.terminal_id)).toEqual(['terminal-1', 'terminal-2']);
    expect(text(h.value)).not.toContain(zh('sessions.terminal.reopen'));
  });
});

const listed = (id: string, extra: Partial<WorkbenchSession> = {}): WorkbenchSession => ({
  id,
  created_at: '2026-11-03T00:00:00.000Z',
  title: `title of ${id}`,
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: 'workspace-a',
  workspace_kind: 'linked_worktree',
  state: 'idle',
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-11-03T00:00:00.000Z',
  changes: null,
  merge: null,
  ...extra,
});
const session = (id: string): Session => ({
  id,
  revision: 4,
  project_id: 'project-a',
  runtime: 'claude',
  state: 'open',
  turn_count: 1,
  workspace_id: 'workspace-a',
});

describe('terminal toggle', () => {
  const header = (terminal?: { open: boolean; busy: boolean; onToggle: () => void }) =>
    mount(() =>
      SessionHeader({
        session: session('session-a'),
        listed: listed('session-a'),
        title: 'title',
        panels: [],
        onPanel: vi.fn(),
        overview: false,
        ...(terminal ? { terminal } : {}),
      }),
    );

  it('switches the terminal on its own, with a dot while a command runs', () => {
    const onToggle = vi.fn();
    const shut = header({ open: false, busy: false, onToggle });
    const toggle = labelled(shut.value, zh('sessions.terminal.title'))!;
    expect(toggle.props['aria-pressed']).toBe(false);
    expect(nodes(toggle).some((n) => n.props.className === 'sh-pip')).toBe(false);
    toggle.props.onClick();
    expect(onToggle).toHaveBeenCalledOnce();
    const running = header({ open: true, busy: true, onToggle });
    const pressed = labelled(running.value, zh('sessions.terminal.running'))!;
    expect(pressed.props['aria-pressed']).toBe(true);
    expect(nodes(pressed).some((n) => n.props.className === 'sh-pip')).toBe(true);
  });
});
