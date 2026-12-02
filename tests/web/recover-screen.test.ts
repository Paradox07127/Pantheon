import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement, type ReactElement } from 'react';
import { find, HookHost, named, text } from './web-hook-host.js';
import { zh } from './i18n-setup.js';
const mock = vi.hoisted(() => ({ board: {} as any }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
import { type SyncStatus } from '@/data/sync';
import { ConnectionGate, CrashScreen, DaemonDown, RecoverBoundary } from '@/shell/RecoverScreen';

const offline: SyncStatus = { state: 'offline', reason: 'connect ECONNREFUSED 127.0.0.1:1' };
const app = createElement('i', { id: 'the-app' });

let keys: EventTarget;
beforeEach(() => {
  vi.useFakeTimers();
  keys = new EventTarget();
  vi.stubGlobal('window', keys);
  vi.stubGlobal('document', { body: { dataset: {} } });
  vi.stubGlobal('location', { reload: vi.fn() });
  vi.stubGlobal('navigator', {
    userAgent: 'Macintosh',
    clipboard: { writeText: vi.fn(async () => {}) },
  });
  mock.board = { board: null, status: { state: 'connecting' }, reconnect: vi.fn() };
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const button = (tree: ReactElement, label: string) =>
  find(tree, (n) => n.type === 'button' && text(n.props.children).includes(label));

/** The boundary after its child threw, as React leaves it once the error is caught. */
function caught(error: Error, componentStack: string) {
  const boundary = new RecoverBoundary({ children: app });
  boundary.setState = (next: any) => {
    boundary.state = { ...boundary.state, ...next };
  };
  boundary.state = { ...boundary.state, ...RecoverBoundary.getDerivedStateFromError(error) };
  boundary.componentDidCatch(error, { componentStack });
  return boundary.render() as ReactElement<any>;
}

describe('crash page', () => {
  const error = Object.assign(new TypeError("Cannot read properties of undefined (reading 'x')"), {
    stack:
      "TypeError: Cannot read properties of undefined (reading 'x')\n    at Thread (thread.tsx:4)",
  });

  it('renders its child until the child throws, then the crash page with the first error line', () => {
    expect(new RecoverBoundary({ children: app }).render()).toBe(app);
    const page = caught(error, '\n    at Thread\n    at App');
    expect(page.type).toBe(CrashScreen);
    const tree = new HookHost(() => CrashScreen(page.props)).render();
    const alert = find(tree, (n) => n.props.role === 'alert');
    expect(text(alert)).toContain(zh('recover.crash.title'));
    const line = find(alert, (n) => n.props.className === 'rc-e');
    expect(text(line)).toBe("TypeError: Cannot read properties of undefined (reading 'x')");
    expect(text(alert)).toContain(zh('recover.crash.drafts'));
  });
});

describe('daemon connection page', () => {
  const gate = () => new HookHost(() => ConnectionGate({ children: app }));
  const host = (tree: ReactElement) =>
    find(tree, (n) => n.type === 'div' && n.props.children === app);

  it('covers the app while offline before any board arrived', () => {
    mock.board = { ...mock.board, status: offline };
    const tree = gate().render();
    expect(host(tree).props.hidden).toBe(true);
    const page = named(tree, 'DaemonDown');
    const screen = new HookHost(() => DaemonDown(page.props)).render();
    const alert = find(screen, (n) => n.props.role === 'alert');
    expect(text(alert)).toContain(zh('recover.daemon.title'));
    expect(text(find(alert, (n) => n.props.className === 'rc-e'))).toBe(offline.reason);
    expect(button(alert, zh('recover.daemon.retry')).props.disabled).toBe(false);
  });

  it('retries at once, counts the seconds while connecting, and gives way to the app once live', async () => {
    mock.board = { ...mock.board, status: offline };
    const outer = gate();
    outer.render();
    let status: SyncStatus = offline;
    const screen = new HookHost(() => DaemonDown({ status }));
    button(screen.render(), zh('recover.daemon.retry')).props.onClick();
    expect(mock.board.reconnect).toHaveBeenCalledTimes(1);

    status = { state: 'connecting' };
    mock.board = { ...mock.board, status };
    expect(named(outer.render(), 'DaemonDown').props.status).toBe(status);
    let tree = screen.render();
    const waiting = find(tree, (n) => n.props.role === 'status');
    expect(button(waiting, zh('recover.daemon.retry')).props.disabled).toBe(true);
    expect(text(waiting)).toContain('正在连接 daemon，已等 0 秒');
    expect(text(find(waiting, (n) => n.props.className === 'rc-e'))).toBe(offline.reason);
    await vi.advanceTimersByTimeAsync(1000);
    tree = await screen.flush();
    expect(text(tree)).toContain('正在连接 daemon，已等 1 秒');
    await vi.advanceTimersByTimeAsync(2000);
    tree = await screen.flush();
    expect(text(tree)).toContain('正在连接 daemon，已等 3 秒');

    mock.board = { ...mock.board, board: { cursor: 1 }, status: { state: 'live' } };
    const back = outer.render();
    expect(host(back).props.hidden).toBe(false);
    expect(() => named(back, 'DaemonDown')).toThrow();
  });
});
