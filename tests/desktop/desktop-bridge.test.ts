import { afterEach, it, expect, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startDaemon } from '@pantheon/daemon';
import { FixtureAdapter } from '@pantheon/adapters';
import { command, type DesktopBridge } from '@pantheon/protocol';
import type { Project } from '@pantheon/domain';
import type { MenuItemConstructorOptions } from 'electron';
import { DaemonBridge } from '../../apps/desktop/src/main/daemon.js';
import { PANTHEON_VERSION } from '@pantheon/domain/version';
import { awaitWorkspaceReady, eventually, registerWorkspace, user } from '../helpers.js';

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  const spawn = vi.fn(actual.spawn);
  return {
    ...actual,
    spawn,
    // Sandboxes cannot run setuid ps; answer command lines for processes this test knows.
    execFile: vi.fn((file: string, args: string[], ...rest: unknown[]) => {
      if (file !== 'ps')
        return (actual.execFile as (...all: unknown[]) => unknown)(file, args, ...rest);
      const callback = rest.at(-1) as ExecFileCallback;
      const pid = Number(args.at(-1));
      const argv =
        pid === process.pid
          ? process.argv
          : spawn.mock.results.find((result) => result.value?.pid === pid)?.value.spawnargs;
      queueMicrotask(() =>
        argv
          ? callback(null, `${argv.join(' ')}\n`, '')
          : callback(new Error('No such process'), '', ''),
      );
    }),
  };
});
type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function tempRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-desktop-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
async function liveDaemon(options: { workspaceRoot?: string } = {}) {
  const root = tempRoot();
  mkdirSync(path.join(root, 'project'));
  const directory = path.join(root, 'state');
  const daemon = await startDaemon({ directory, adapters: [new FixtureAdapter()], ...options });
  cleanups.push(() => daemon.close());
  const bridge = new DaemonBridge({
    directory,
    packaged: true,
    repo: root,
    logFile: path.join(root, 'daemon.log'),
  });
  return { root, directory, daemon, bridge };
}
const openProject = (root: string) =>
  command(user.id, 'project.open', {
    name: 'desktop',
    roots: [path.join(root, 'project')],
  });

it('finds a live daemon from daemon.json and relays commands and queries', async () => {
  const { root, directory, daemon, bridge } = await liveDaemon();
  expect(await bridge.daemon()).toEqual({
    ok: true,
    value: {
      url: daemon.url,
      version: PANTHEON_VERSION,
      protocol_version: 1,
      started_here: false,
      data_dir: directory,
    },
  });
  const opened = await bridge.command(openProject(root));
  expect(opened.ok).toBe(true);
  const project = (opened as { value: Project }).value;
  expect(project.name).toBe('desktop');
  const board = await bridge.query('board', { project_id: project.id });
  expect(board.ok && (board.value as { projects: Project[] }).projects.map((p) => p.id)).toEqual([
    project.id,
  ]);
  expect(await bridge.query('needs_you.list', { project_id: project.id })).toMatchObject({
    ok: true,
  });
});

it('refuses a daemon of another protocol version and connects once the versions match', async () => {
  const root = tempRoot();
  const directory = path.join(root, 'state');
  mkdirSync(directory);
  writeFileSync(path.join(directory, 'user.token'), 'token');
  let protocol_version = 2;
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(
      JSON.stringify(
        request.url === '/health'
          ? { service: 'pantheon', protocol_version, version: '0.1.0' }
          : request.url === '/v1/commands'
            ? { receipt: null }
            : [],
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  writeFileSync(
    path.join(directory, 'daemon.json'),
    JSON.stringify({
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      token_file: path.join(directory, 'user.token'),
      pid: process.pid,
    }),
  );
  const bridge = new DaemonBridge({
    directory,
    packaged: true,
    repo: root,
    logFile: path.join(root, 'daemon.log'),
  });
  const mismatch = {
    ok: false,
    error: { code: 'protocol_mismatch', message: 'daemon protocol 2, app 1' },
  };
  expect(await bridge.command(openProject(root))).toEqual(mismatch);
  expect(await bridge.query('capabilities')).toEqual(mismatch);
  protocol_version = 1;
  expect(await bridge.command(openProject(root))).toEqual({ ok: true, value: null });
  expect(await bridge.query('capabilities')).toEqual({ ok: true, value: [] });
});

it('opens only a registered workspace whose directory exists', async () => {
  const cache = path.join(process.cwd(), 'node_modules/.cache');
  mkdirSync(cache, { recursive: true });
  // Worktrees need a managed workspace root outside temporary directories.
  const workspaceRoot = mkdtempSync(path.join(cache, 'pantheon-desktop-'));
  cleanups.push(() => rmSync(workspaceRoot, { recursive: true, force: true }));
  const { root, daemon, bridge } = await liveDaemon({ workspaceRoot });
  const project = ((await bridge.command(openProject(root))) as { value: Project }).value;
  const workspace = await awaitWorkspaceReady(
    daemon.control,
    registerWorkspace(daemon.control, {
      project_id: project.id,
      kind: 'linked_worktree',
      source: project.roots[0]!,
      base_ref: 'HEAD',
    }),
  );
  const launched: string[] = [];
  const launch = async (directory: string) => {
    launched.push(directory);
    return { ok: true as const, value: null };
  };
  expect(await bridge.openWorkspace('unregistered', launch)).toMatchObject({
    ok: false,
    error: { code: 'not_found' },
  });
  expect(launched).toEqual([]);
  expect(await bridge.openWorkspace(workspace.id, launch)).toEqual({ ok: true, value: null });
  expect(launched).toEqual([workspace.path]);
  rmSync(workspace.path, { recursive: true, force: true });
  expect(await bridge.openWorkspace(workspace.id, launch)).toMatchObject({
    ok: false,
    error: { code: 'workspace_missing' },
  });
  expect(launched).toHaveLength(1);
});

async function startDevelopmentDaemon() {
  const root = tempRoot();
  const directory = path.join(root, 'state');
  const bridge = new DaemonBridge({
    directory,
    packaged: false,
    repo: path.resolve(import.meta.dirname, '../..'),
    logFile: path.join(root, 'logs/daemon.log'),
  });
  const started = () =>
    vi.mocked(spawn).mock.results.find((result) => result.value?.pid === bridge.startedPid)?.value;
  cleanups.push(async () => {
    if (bridge.startedPid === undefined) return;
    const child = started();
    expect(child).toBeDefined();
    child.kill('SIGTERM');
    await eventually(() => !existsSync(path.join(directory, 'daemon.json')), undefined, 10000);
  });
  const info = await bridge.daemon();
  return { directory, bridge, info, started };
}

it('starts a daemon in development when none is live', async () => {
  vi.stubEnv('PANTHEON_ALLOW_FIXTURE', undefined);
  cleanups.push(() => {
    vi.unstubAllEnvs();
  });
  const { directory, bridge, info, started } = await startDevelopmentDaemon();
  expect(info).toMatchObject({
    ok: true,
    value: { started_here: true, version: PANTHEON_VERSION },
  });
  expect(bridge.startedPid).toBeTypeOf('number');
  expect(started().spawnargs).not.toContain('--allow-fixture');
  expect(existsSync(path.join(directory, 'daemon.json'))).toBe(true);
  expect(await bridge.query('capabilities')).toMatchObject({ ok: true });
});

it('does not reload or stop a daemon whose command line is not its own', async () => {
  const { root, directory } = await liveDaemon();
  const bridge = new DaemonBridge({
    directory,
    packaged: false,
    repo: path.resolve(import.meta.dirname, '../..'),
    logFile: path.join(root, 'daemon.log'),
  });
  const query = vi.spyOn(bridge, 'query');
  await bridge.reloadDaemon();
  await bridge.stopDaemon();
  expect(query).not.toHaveBeenCalled();
  expect(existsSync(path.join(root, 'daemon.log'))).toBe(false);
  expect(await bridge.query('capabilities')).toMatchObject({ ok: true });
});

it('stops the daemon it owns', async () => {
  const { directory, bridge } = await startDevelopmentDaemon();
  await bridge.stopDaemon();
  await eventually(() => !existsSync(path.join(directory, 'daemon.json')), undefined, 10000);
});

const ELECTRON = '../../apps/desktop/node_modules/electron/index.js';
type Handler = (...args: any[]) => unknown;
/** Records listeners by name and calls them on emit. */
class Emitter {
  listeners = new Map<string, Handler[]>();
  on(name: string, fn: Handler) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]);
    return this;
  }
  once(name: string, fn: Handler) {
    const wrapped = (...args: unknown[]) => {
      this.listeners.set(
        name,
        (this.listeners.get(name) ?? []).filter((l) => l !== wrapped),
      );
      fn(...args);
    };
    return this.on(name, wrapped);
  }
  emit(name: string, ...args: unknown[]) {
    for (const fn of this.listeners.get(name) ?? []) fn(...args);
  }
}

function fakeMainElectron(root: string, lock = true) {
  const handlers = new Map<string, Handler>();
  const windows: FakeWindow[] = [];
  const notifications: FakeNotification[] = [];
  class FakeContents extends Emitter {
    mainFrame = {};
    loading = true;
    sent: unknown[][] = [];
    send(...args: unknown[]) {
      this.sent.push(args);
    }
    isLoading() {
      return this.loading;
    }
    isDestroyed() {
      return false;
    }
    getOSProcessId() {
      return 1;
    }
    zoom = 1;
    getZoomFactor() {
      return this.zoom;
    }
    url = '';
    title = '';
    navigationHistory = {
      canGoBack: vi.fn(() => false),
      canGoForward: vi.fn(() => false),
      goBack: vi.fn(),
      goForward: vi.fn(),
    };
    loadURL = vi.fn(async (url: string) => {
      this.url = url;
    });
    getURL() {
      return this.url;
    }
    getTitle() {
      return this.title;
    }
    reload = vi.fn();
    close = vi.fn();
    popup?: Handler;
    setWindowOpenHandler(handler: Handler) {
      this.popup = handler;
    }
  }
  class FakeWindow extends Emitter {
    static getFocusedWindow() {
      return null;
    }
    static getAllWindows() {
      return windows;
    }
    contentView = { addChildView: vi.fn(), removeChildView: vi.fn() };
    webContents = new FakeContents();
    shown = 0;
    focused = 0;
    hidden = 0;
    overlays: unknown[] = [];
    constructor(public options: Record<string, unknown>) {
      super();
      // The tray's hidden popover is left out; these tests count the other windows.
      if (options.frame !== false) windows.push(this);
    }
    setTitleBarOverlay(overlay: unknown) {
      this.overlays.push(overlay);
    }
    setBackgroundColor() {}
    setIcon() {}
    show() {
      this.shown++;
    }
    hide() {
      this.hidden++;
    }
    isFullScreen() {
      return false;
    }
    focus() {
      this.focused++;
    }
    maximize() {}
    loadURL() {
      return Promise.resolve();
    }
    loadFile() {
      return Promise.resolve();
    }
    getNormalBounds() {
      return { x: 0, y: 0, width: 1200, height: 800 };
    }
    getContentSize() {
      return [1200, 800];
    }
    getMediaSourceId() {
      return `window:${windows.indexOf(this) + 1}:0`;
    }
    isMaximized() {
      return false;
    }
  }
  class FakeNotification extends Emitter {
    constructor(public options: { title: string; body: string }) {
      super();
      notifications.push(this);
    }
    show() {}
  }
  const app = Object.assign(new Emitter(), {
    isPackaged: true,
    name: 'Pantheon',
    setPath() {},
    getPath: (name: string) => path.join(root, name),
    getAppPath: () => path.join(root, 'app'),
    getPreferredSystemLanguages: () => ['zh-Hans-CN'],
    whenReady: () => Promise.resolve(),
    getVersion: () => '1.2.3',
    setAboutPanelOptions() {},
    requestSingleInstanceLock: () => lock,
    setAppUserModelId() {},
    setUserTasks() {},
    setAsDefaultProtocolClient() {},
    quits: 0,
    quit() {
      app.quits++;
    },
  });
  const workArea = { x: 0, y: 0, width: 1600, height: 1000 };
  const menus: MenuItemConstructorOptions[][] = [];
  const views: FakeView[] = [];
  class FakeView {
    webContents = new FakeContents();
    setBounds = vi.fn();
    constructor(public options: unknown) {
      views.push(this);
    }
  }
  const protocol = {
    registerSchemesAsPrivileged: vi.fn(),
    handle: vi.fn(),
  };
  const sessions = new Map<string, { requestHandler?: Handler; checkHandler?: Handler }>();
  const module = {
    app,
    protocol,
    session: {
      defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} },
      fromPartition(partition: string) {
        const found = sessions.get(partition) ?? {};
        sessions.set(partition, found);
        return {
          setPermissionRequestHandler: (handler: Handler) => (found.requestHandler = handler),
          setPermissionCheckHandler: (handler: Handler) => (found.checkHandler = handler),
        };
      },
    },
    WebContentsView: FakeView,
    BrowserWindow: FakeWindow,
    Notification: FakeNotification,
    dialog: {},
    powerMonitor: new Emitter(),
    systemPreferences: Object.assign(new Emitter(), {
      getMediaAccessStatus: vi.fn((_media: string) => 'granted'),
    }),
    desktopCapturer: { getSources: vi.fn(async (_options: unknown): Promise<unknown[]> => []) },
    nativeTheme: { shouldUseDarkColors: false, on() {} },
    shell: { openExternal: vi.fn(async () => {}) },
    ipcMain: { handle: (channel: string, fn: Handler) => handlers.set(channel, fn), on() {} },
    Menu: {
      buildFromTemplate: (template: MenuItemConstructorOptions[]) => {
        menus.push(template);
        return { popup() {} };
      },
      setApplicationMenu() {},
    },
    screen: {
      getAllDisplays: () => [{ workArea, size: workArea, scaleFactor: 2 }],
      getPrimaryDisplay: () => ({ workArea }),
    },
    Tray: class extends Emitter {
      setTitle() {}
      setToolTip() {}
      setContextMenu() {}
    },
    nativeImage: { createFromBuffer: () => ({ setTemplateImage() {} }) },
  };
  return { module, handlers, windows, notifications, menus, views, protocol, sessions, root };
}

async function startMain(platform: NodeJS.Platform = process.platform) {
  const root = tempRoot();
  vi.stubEnv('PANTHEON_DATA_DIR', path.join(root, 'state'));
  const real = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...real, value: platform });
  cleanups.push(() => {
    Object.defineProperty(process, 'platform', real);
    vi.unstubAllEnvs();
    vi.doUnmock(ELECTRON);
    vi.resetModules();
  });
  const electron = fakeMainElectron(root);
  vi.doMock(ELECTRON, () => ({ ...electron.module, default: electron.module }));
  vi.resetModules();
  await import('../../apps/desktop/src/main/index.js');
  await eventually(() => electron.windows.length === 1);
  return electron;
}

it('owns one isolated browser view per window, reports state and releases it on close', async () => {
  const electron = await startMain();
  const first = electron.windows[0]!;
  const call = (name: string, input: unknown, window = first) =>
    electron.handlers.get(`pantheon:${name}`)!(
      { sender: window.webContents, senderFrame: window.webContents.mainFrame },
      input,
    ) as Promise<any>;
  const bounds = { x: 12, y: 40, width: 640, height: 480 };
  const opened = await call('browserOpen', { url: 'http://localhost:3000', bounds });
  expect(opened).toMatchObject({ ok: true, value: { id: expect.any(String) } });
  const id = opened.value.id;
  const view = electron.views[0]!;
  expect(view.options).toEqual({
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      partition: 'persist:pantheon-browser',
    },
  });
  expect(first.contentView.addChildView).toHaveBeenCalledWith(view);
  expect(view.setBounds).toHaveBeenCalledWith(bounds);
  expect(await call('browserOpen', { url: 'https://example.com', bounds })).toEqual(opened);
  expect(electron.views).toHaveLength(1);
  expect(view.webContents.loadURL).toHaveBeenLastCalledWith('https://example.com/');
  expect(await call('browserNavigate', { id, url: 'http://127.0.0.1:9000/app' })).toEqual({
    ok: true,
    value: null,
  });
  view.webContents.title = 'Preview';
  view.webContents.navigationHistory.canGoBack.mockReturnValue(true);
  for (const event of [
    'did-start-loading',
    'did-stop-loading',
    'did-navigate',
    'did-navigate-in-page',
    'page-title-updated',
  ]) {
    view.webContents.emit(event);
    expect(first.webContents.sent.at(-1)).toEqual([
      'pantheon:browser-state',
      {
        id,
        url: 'http://127.0.0.1:9000/app',
        title: 'Preview',
        can_go_back: true,
        can_go_forward: false,
        loading: true,
      },
    ]);
  }
  await call('browserBack', { id });
  await call('browserForward', { id });
  await call('browserReload', { id });
  expect(view.webContents.navigationHistory.goBack).toHaveBeenCalledOnce();
  expect(view.webContents.navigationHistory.goForward).not.toHaveBeenCalled();
  expect(view.webContents.reload).toHaveBeenCalledOnce();
  await call('browserSetBounds', { id, bounds: { ...bounds, width: 800 } });
  expect(view.setBounds).toHaveBeenLastCalledWith({ ...bounds, width: 800 });
  expect(view.webContents.popup!({ url: 'https://example.com/popup' })).toEqual({ action: 'deny' });
  expect(electron.module.shell.openExternal).toHaveBeenCalledWith('https://example.com/popup');
  for (const event of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
    const blocked = { url: 'file:///etc/passwd', preventDefault: vi.fn() };
    view.webContents.emit(event, blocked);
    expect(blocked.preventDefault).toHaveBeenCalledOnce();
  }
  await call('openWindow', { kind: 'project', project_id: 'preview-project' });
  const second = electron.windows[1]!;
  expect(await call('browserReload', { id }, second)).toMatchObject({ ok: false });
  const other = await call('browserOpen', { url: 'https://example.org', bounds }, second);
  expect(other.value.id).not.toBe(id);
  await call('browserClose', { id });
  expect(first.contentView.removeChildView).toHaveBeenCalledWith(view);
  expect(view.webContents.close).toHaveBeenCalledOnce();
  expect(await call('browserReload', { id })).toMatchObject({ ok: false });
  second.emit('closed');
  expect(electron.views[1]!.webContents.close).toHaveBeenCalledOnce();
});

it('denies every permission request and check of the browser view session', async () => {
  const electron = await startMain();
  const first = electron.windows[0]!;
  await electron.handlers.get('pantheon:browserOpen')!(
    { sender: first.webContents, senderFrame: first.webContents.mainFrame },
    { url: 'https://example.com', bounds: { x: 0, y: 0, width: 400, height: 300 } },
  );
  const browserSession = electron.sessions.get('persist:pantheon-browser');
  expect(browserSession?.requestHandler).toBeTypeOf('function');
  expect(browserSession?.checkHandler).toBeTypeOf('function');
  const view = electron.views[0]!;
  for (const [permission, details] of [
    ['media', { mediaTypes: ['audio'] }],
    ['media', { mediaTypes: ['video'] }],
    ['notifications', {}],
    ['geolocation', {}],
    ['clipboard-read', {}],
  ] as const) {
    const answer = vi.fn();
    browserSession!.requestHandler!(view.webContents, permission, answer, details);
    expect(answer).toHaveBeenCalledExactlyOnceWith(false);
    expect(
      browserSession!.checkHandler!(view.webContents, permission, 'https://example.com', {}),
    ).toBe(false);
  }
});

it('rejects browser IPC from other senders, invalid URLs, bounds and ids before touching a view', async () => {
  const electron = await startMain();
  const window = electron.windows[0]!;
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  const open = electron.handlers.get('pantheon:browserOpen')!;
  const bounds = { x: 0, y: 0, width: 400, height: 300 };
  for (const input of [
    null,
    {},
    { url: 10, bounds },
    ...[
      'file:///etc/passwd',
      'javascript:alert(1)',
      'mailto:a@b.com',
      'pantheon-visual://page/',
      'invalid',
    ].map((url) => ({ url, bounds })),
    ...[
      { ...bounds, width: -1 },
      { ...bounds, x: NaN },
      { ...bounds, height: 1.5 },
      { x: 0, y: 0 },
    ].map((bounds) => ({ url: 'https://example.com', bounds })),
  ]) {
    expect(await open(event, input)).toMatchObject({
      ok: false,
      error: { code: 'invalid_input' },
    });
  }
  expect(electron.views).toHaveLength(0);
  for (const name of [
    'browserOpen',
    'browserNavigate',
    'browserBack',
    'browserForward',
    'browserReload',
    'browserSetBounds',
    'browserClose',
    'visualServe',
    'listBrowsers',
    'chooseBrowser',
  ]) {
    expect(
      await electron.handlers.get(`pantheon:${name}`)!({ sender: {}, senderFrame: {} }, {}),
    ).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } });
    expect(
      await electron.handlers.get(`pantheon:${name}`)!({ ...event, senderFrame: {} }, {}),
    ).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } });
  }
  const opened: any = await open(event, { url: 'https://example.com', bounds });
  const id = opened.value.id;
  for (const name of [
    'browserNavigate',
    'browserBack',
    'browserForward',
    'browserReload',
    'browserSetBounds',
    'browserClose',
  ]) {
    expect(await electron.handlers.get(`pantheon:${name}`)!(event, { id: 1 })).toMatchObject({
      ok: false,
    });
    expect(
      await electron.handlers.get(`pantheon:${name}`)!(event, { id: 'missing' }),
    ).toMatchObject({ ok: false });
  }
  expect(
    await electron.handlers.get('pantheon:browserNavigate')!(event, {
      id,
      url: 'file:///etc/passwd',
    }),
  ).toMatchObject({ ok: false });
  expect(
    await electron.handlers.get('pantheon:browserSetBounds')!(event, { id, bounds: null }),
  ).toMatchObject({ ok: false });
  electron.views[0]!.webContents.loadURL.mockRejectedValueOnce(new Error('Connection refused'));
  expect(
    await electron.handlers.get('pantheon:browserNavigate')!(event, {
      id,
      url: 'http://localhost:3000',
    }),
  ).toMatchObject({ ok: false, error: { code: 'browser_load_failed' } });
});

it('registers isolated visual origins before readiness and serves only stored pages and chart assets', async () => {
  const electron = await startMain();
  expect(electron.protocol.registerSchemesAsPrivileged).toHaveBeenCalledWith([
    {
      scheme: 'pantheon-visual',
      privileges: { standard: true, secure: true, supportFetchAPI: true },
    },
    { scheme: 'pantheon-app', privileges: { standard: true, secure: true } },
  ]);
  expect(electron.protocol.registerSchemesAsPrivileged.mock.invocationCallOrder[0]).toBeLessThan(
    electron.protocol.handle.mock.invocationCallOrder[0]!,
  );
  const serve = electron.handlers.get('pantheon:visualServe')!;
  const window = electron.windows[0]!;
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  const html = '<h1>Visual</h1><script>window.drawn = true</script>';
  const first: any = await serve(event, { html });
  const second: any = await serve(event, { html: 'second' });
  expect(new URL(first.value.url).host).not.toBe(new URL(second.value.url).host);
  const respond = electron.protocol.handle.mock.calls[0]![1] as (
    request: Request,
  ) => Promise<Response>;
  const response = await respond(new Request(first.value.url));
  expect(await response.text()).toBe(html);
  expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
  expect(response.headers.get('Content-Security-Policy')).toBe(
    "default-src 'none'; script-src 'unsafe-inline' pantheon-visual://" +
      new URL(first.value.url).host +
      "/libraries/charts.js; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'",
  );
  for (const suffix of ['private', 'libraries/unknown.js', 'libraries/../../main/index.js'])
    expect((await respond(new Request(first.value.url + suffix))).status).toBe(404);
  expect(await serve(event, { html: 1 })).toMatchObject({
    ok: false,
    error: { code: 'invalid_input' },
  });
  for (let index = 0; index < 199; index++) await serve(event, { html: String(index) });
  expect((await respond(new Request(first.value.url))).status).toBe(404);
  expect((await respond(new Request(second.value.url))).status).toBe(200);
  window.emit('closed');
  expect((await respond(new Request(second.value.url))).status).toBe(404);
});

it('streams a terminal through the preload until the page ends it', async () => {
  const ipc = new Emitter();
  const send = vi.fn();
  const invoke = vi.fn(async () => ({ ok: true, value: 'Firefox' }));
  let exposed: DesktopBridge;
  cleanups.push(() => {
    vi.doUnmock(ELECTRON);
    vi.resetModules();
  });
  const module = {
    contextBridge: {
      exposeInMainWorld: (_name: string, api: DesktopBridge) => {
        exposed = api;
      },
    },
    ipcRenderer: Object.assign(ipc, { invoke, send, sendSync() {}, removeListener() {} }),
  };
  vi.doMock(ELECTRON, () => ({ ...module, default: module }));
  vi.resetModules();
  await import('../../apps/desktop/src/preload/index.js');
  expect(await exposed!.chosenBrowser()).toEqual({ ok: true, value: 'Firefox' });
  expect(invoke).toHaveBeenCalledWith('pantheon:chosenBrowser');
  await exposed!.visualServe({ html: '<p>x</p>', hosts: ['https://cdn.example.com'] });
  expect(invoke).toHaveBeenLastCalledWith('pantheon:visualServe', {
    html: '<p>x</p>',
    hosts: ['https://cdn.example.com'],
  });
  const frames: unknown[] = [];
  const end = exposed!.terminalSubscribe('terminal-1', (frame) => frames.push(frame));
  const [channel, id, terminal] = send.mock.calls.at(-1)!;
  expect([channel, terminal]).toEqual(['pantheon:terminalSubscribe', 'terminal-1']);
  const bytes = new Uint8Array([104, 105]);
  ipc.emit('pantheon:terminal', {}, id, { data: bytes });
  ipc.emit('pantheon:terminal', {}, id + 1, { data: bytes });
  ipc.emit('pantheon:terminal', {}, id, { exit: 0 });
  expect(frames).toEqual([{ data: bytes }, { exit: 0 }]);
  end();
  expect(send).toHaveBeenLastCalledWith('pantheon:terminalUnsubscribe', id);
  ipc.emit('pantheon:terminal', {}, id, { data: bytes });
  expect(frames).toHaveLength(2);
});

/** A captured image as desktopCapturer hands it over; no bytes is an empty image. */
const capturedImage = (bytes: number[]) => ({
  isEmpty: () => bytes.length === 0,
  toDataURL: () => `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`,
  toPNG: () => Buffer.from(bytes),
});

it('captures a window at the display pixel size and attaches it to the project as a PNG', async () => {
  const electron = await startMain('darwin');
  const daemon = await import('../../apps/desktop/src/main/daemon.js');
  const meta = { id: 'attachment', name: 'Safari-Start Page.png', mime: 'image/png', size: 3 };
  const attach = vi
    .spyOn(daemon.DaemonBridge.prototype, 'attach')
    .mockResolvedValue({ ok: true, value: meta });
  cleanups.push(() => attach.mockRestore());
  const window = electron.windows[0]!;
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  const { getSources } = electron.module.desktopCapturer;
  getSources.mockResolvedValue([
    { id: window.getMediaSourceId(), name: 'Pantheon', thumbnail: capturedImage([1]) },
    { id: 'window:200:0', name: 'Safari/Start Page', thumbnail: capturedImage([7, 8, 9]) },
  ]);
  const snapshot = electron.handlers.get('pantheon:snapshotWindow')!;
  // Only a window the picker listed can be captured.
  expect(await snapshot(event, 'project-a', 'window:200:0')).toMatchObject({
    ok: false,
    error: { code: 'window_unavailable' },
  });
  await electron.handlers.get('pantheon:listWindowSnapshots')!(event);
  expect(await snapshot(event, 'project-a', 'window:200:0')).toEqual({ ok: true, value: meta });
  expect(getSources).toHaveBeenLastCalledWith({
    types: ['window'],
    thumbnailSize: { width: 3200, height: 2000 },
  });
  expect(attach).toHaveBeenCalledOnce();
  const [project, name, mime, bytes] = attach.mock.calls[0]!;
  expect([project, name, mime, [...bytes]]).toEqual([
    'project-a',
    'Safari-Start Page.png',
    'image/png',
    [7, 8, 9],
  ]);
  expect(await snapshot(event, 'project-a', window.getMediaSourceId())).toMatchObject({
    ok: false,
    error: { code: 'window_unavailable' },
  });
  expect(attach).toHaveBeenCalledOnce();
});
