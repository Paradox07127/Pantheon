import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MenuItemConstructorOptions } from 'electron';
import { titleBarOverlay, windowChrome } from '../../apps/desktop/src/main/window.js';
import { eventually } from '../helpers.js';

const ELECTRON = '../../apps/desktop/node_modules/electron/index.js';
type Handler = (...args: any[]) => unknown;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function tempRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-windows-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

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

function fakeElectron(root: string) {
  const handlers = new Map<string, Handler>();
  const ipcListeners = new Map<string, Handler>();
  const windows: FakeWindow[] = [];
  const trays: FakeTray[] = [];
  const notices: { title: string; body: string }[] = [];
  const notifications: Emitter[] = [];
  const appMenus: MenuItemConstructorOptions[][] = [];
  const popups: { template: MenuItemConstructorOptions[]; options: unknown }[] = [];
  const builtMenus: (Emitter & { template: MenuItemConstructorOptions[] })[] = [];
  let appMenu: unknown = null;
  let focusedWindow: FakeWindow | null = null;
  class FakeContents extends Emitter {
    mainFrame = {};
    destroyed = false;
    crashed = false;
    sent: unknown[][] = [];
    send(...args: unknown[]) {
      this.sent.push(args);
    }
    isLoading() {
      return false;
    }
    isDestroyed() {
      return this.destroyed;
    }
    getOSProcessId() {
      return this.crashed ? 0 : 1;
    }
    zoom = 1;
    getZoomFactor() {
      return this.zoom;
    }
    reload = vi.fn();
    replaceMisspelling = vi.fn();
    setWindowOpenHandler() {}
  }
  class FakeWindow extends Emitter {
    static getFocusedWindow() {
      return focusedWindow;
    }
    webContents = new FakeContents();
    shown = 0;
    focused = 0;
    hidden = 0;
    onTop = false;
    onTopLevel: string | undefined;
    allWorkspaces = false;
    overlays: unknown[] = [];
    overlayIcons: unknown[][] = [];
    background = '';
    visible = false;
    size: number[] = [];
    position: number[] = [];
    loaded: unknown[][] = [];
    contentView = { addChildView() {}, removeChildView() {} };
    constructor(public options: Record<string, unknown>) {
      super();
      windows.push(this);
    }
    show() {
      this.shown++;
      this.visible = true;
    }
    hide() {
      this.hidden++;
      this.visible = false;
    }
    focus() {
      this.focused++;
    }
    isVisible() {
      return this.visible;
    }
    isFocused() {
      return focusedWindow === this;
    }
    setBackgroundColor(colour: string) {
      this.background = colour;
    }
    setSize(width: number, height: number) {
      this.size = [width, height];
    }
    getSize() {
      return this.size.length > 0
        ? this.size
        : [this.options.width as number, this.options.height as number];
    }
    setPosition(x: number, y: number) {
      this.position = [x, y];
    }
    destroy() {
      this.webContents.destroyed = true;
      this.emit('closed');
    }
    isFullScreen() {
      return false;
    }
    maximize() {}
    setTitleBarOverlay(overlay: unknown) {
      this.overlays.push(overlay);
    }
    setOverlayIcon(...args: unknown[]) {
      this.overlayIcons.push(args);
    }
    setIcon() {}
    flashes: boolean[] = [];
    flashFrame(on: boolean) {
      this.flashes.push(on);
    }
    setAlwaysOnTop(on: boolean, level?: string) {
      this.onTop = on;
      this.onTopLevel = level;
    }
    setVisibleOnAllWorkspaces(on: boolean) {
      this.allWorkspaces = on;
    }
    showInactive() {
      this.shown++;
      this.visible = true;
    }
    getPosition() {
      return this.position;
    }
    loadURL(...args: unknown[]) {
      this.loaded.push(args);
      return Promise.resolve();
    }
    loadFile(...args: unknown[]) {
      this.loaded.push(args);
      return Promise.resolve();
    }
    getNormalBounds() {
      return { x: 0, y: 0, width: 1200, height: 800 };
    }
    isMaximized() {
      return false;
    }
    /** As Electron does: closed follows unless a close listener prevents it. */
    close() {
      const event = { prevented: false, preventDefault: () => (event.prevented = true) };
      this.emit('close', event);
      if (!event.prevented) this.emit('closed');
      return !event.prevented;
    }
  }
  class FakeTray extends Emitter {
    title: string | undefined;
    tooltip: string | undefined;
    destroyed = false;
    menus: MenuItemConstructorOptions[][] = [];
    constructor(readonly image: { bytes: number; scaleFactor: number; template: boolean }) {
      super();
      trays.push(this);
    }
    getBounds() {
      return { x: 900, y: 0, width: 24, height: 24 };
    }
    setTitle(title: string) {
      this.title = title;
    }
    setToolTip(tooltip: string) {
      this.tooltip = tooltip;
    }
    setContextMenu(menu: { template: MenuItemConstructorOptions[] }) {
      this.menus.push(menu.template);
    }
    popUpContextMenu(menu: { template: MenuItemConstructorOptions[] }) {
      this.menus.push(menu.template);
    }
    destroy() {
      this.destroyed = true;
    }
  }
  const app = Object.assign(new Emitter(), {
    isPackaged: true,
    name: 'Pantheon',
    setPath() {},
    getPath: (name: string) => path.join(root, name),
    getAppPath: () => path.join(root, 'app'),
    getVersion: () => '1.2.3',
    commandLine: { appendSwitch: vi.fn(), hasSwitch: vi.fn(() => false) },
    aboutPanels: [] as Record<string, unknown>[],
    setAboutPanelOptions(options: Record<string, unknown>) {
      app.aboutPanels.push(options);
    },
    showAboutPanel: vi.fn(),
    getPreferredSystemLanguages: () => ['zh-Hans-CN'],
    whenReady: () => Promise.resolve(),
    requestSingleInstanceLock: () => true,
    /** Each app id set, with the number of windows open at the time. */
    appIds: [] as [string, number][],
    setAppUserModelId(id: string) {
      app.appIds.push([id, windows.length]);
    },
    focusCalls: [] as unknown[],
    focus(options?: unknown) {
      app.focusCalls.push(options);
    },
    badgeCounts: [] as number[],
    setBadgeCount(count: number) {
      app.badgeCounts.push(count);
      return true;
    },
    userTasks: [] as unknown[],
    setUserTasks(tasks: unknown) {
      app.userTasks.push(tasks);
      return true;
    },
    // Only macOS has a Dock.
    dock:
      process.platform === 'darwin'
        ? {
            menus: [] as MenuItemConstructorOptions[][],
            bounces: [] as string[],
            setMenu(menu: { template: MenuItemConstructorOptions[] }) {
              this.menus.push(menu.template);
            },
            bounce(type: string) {
              this.bounces.push(type);
              return this.bounces.length;
            },
            setBadge() {},
            setIcon() {},
          }
        : undefined,
    protocolClients: [] as string[],
    setAsDefaultProtocolClient(scheme: string) {
      app.protocolClients.push(scheme);
      return true;
    },
    setActivationPolicy: vi.fn(),
    recentDocuments: [] as string[],
    addRecentDocument(file: string) {
      app.recentDocuments.push(file);
    },
    loginItem: { openAtLogin: false },
    loginItemSets: [] as unknown[],
    getLoginItemSettings: () => ({ ...app.loginItem }),
    setLoginItemSettings(settings: { openAtLogin: boolean }) {
      app.loginItemSets.push(settings);
      app.loginItem = { ...app.loginItem, ...settings };
    },
    quits: 0,
    exits: 0,
    quit() {
      const event = { prevented: false, preventDefault: () => (event.prevented = true) };
      app.emit('before-quit', event);
      if (event.prevented) return;
      const willQuit = { prevented: false, preventDefault: () => (willQuit.prevented = true) };
      app.emit('will-quit', willQuit);
      if (!willQuit.prevented) app.quits++;
    },
    exit() {
      app.exits++;
    },
  });
  const views: FakeView[] = [];
  class FakeView {
    webContents = Object.assign(new FakeContents(), {
      navigationHistory: { canGoBack: () => false, canGoForward: () => false },
      getURL: () => 'https://example.com/',
      getTitle: () => 'Example',
      loadURL: async () => {},
      close() {},
      capturePage: vi.fn(async (): Promise<unknown> => ({ isEmpty: () => true })),
    });
    setBounds() {}
    constructor(readonly options: unknown) {
      views.push(this);
    }
  }
  /** Records the permission handlers main installs on a session. */
  const permissionSession = () => ({
    requestHandler: undefined as Handler | undefined,
    checkHandler: undefined as Handler | undefined,
    setPermissionRequestHandler(handler: Handler) {
      this.requestHandler = handler;
    },
    setPermissionCheckHandler(handler: Handler) {
      this.checkHandler = handler;
    },
  });
  const workArea = { x: 0, y: 0, width: 1600, height: 1000 };
  type Area = typeof workArea;
  let displays: { bounds: Area; workArea: Area }[] = [{ bounds: workArea, workArea }];
  const inside = (point: { x: number; y: number }, area: Area) =>
    point.x >= area.x &&
    point.x < area.x + area.width &&
    point.y >= area.y &&
    point.y < area.y + area.height;
  const module = {
    app,
    BrowserWindow: FakeWindow,
    WebContentsView: FakeView,
    session: { defaultSession: permissionSession(), fromPartition: () => permissionSession() },
    protocol: { registerSchemesAsPrivileged() {}, handle() {} },
    Notification: class extends Emitter {
      constructor(readonly options: { title: string; body: string }) {
        super();
        notifications.push(this);
      }
      show() {
        notices.push(this.options);
      }
    },
    dialog: {
      showMessageBox: vi.fn(async (_window: unknown, _options: unknown) => ({
        response: 1,
        checkboxChecked: false,
      })),
      showOpenDialog: vi.fn(async (_window: unknown, _options: unknown) => ({
        canceled: true,
        filePaths: [] as string[],
      })),
    },
    powerMonitor: new Emitter(),
    powerSaveBlocker: { start: () => 1, stop() {} },
    nativeTheme: Object.assign(new Emitter(), { shouldUseDarkColors: false }) as Emitter & {
      shouldUseDarkColors: boolean;
      themeSource?: string;
    },
    shell: { showItemInFolder: vi.fn() },
    clipboard: { writeText: vi.fn() },
    /** accent is what getAccentColor answers, RRGGBBAA. */
    systemPreferences: Object.assign(new Emitter(), {
      accent: '0a84ffff',
      getAccentColor(): string {
        return this.accent;
      },
    }),
    ipcMain: {
      handle: (channel: string, fn: Handler) => handlers.set(channel, fn),
      on: (channel: string, fn: Handler) => ipcListeners.set(channel, fn),
    },
    Menu: {
      buildFromTemplate: (template: MenuItemConstructorOptions[]) => {
        const menu = Object.assign(new Emitter(), {
          template,
          popup: (options: unknown) => popups.push({ template, options }),
        });
        builtMenus.push(menu);
        return menu;
      },
      setApplicationMenu: (menu: { template: MenuItemConstructorOptions[] }) => {
        appMenu = menu;
        appMenus.push(menu.template);
      },
      getApplicationMenu: () => appMenu,
    },
    screen: {
      getAllDisplays: () => displays,
      getPrimaryDisplay: () => displays[0]!,
      getDisplayNearestPoint: (point: { x: number; y: number }) =>
        displays.find((display) => inside(point, display.bounds)) ?? displays[0]!,
    },
    Tray: FakeTray,
    nativeImage: {
      createFromBuffer: (buffer: Buffer, options?: { scaleFactor: number }) => ({
        bytes: buffer.length,
        scaleFactor: options?.scaleFactor,
        template: false,
        setTemplateImage(on: boolean) {
          this.template = on;
        },
      }),
      createFromBitmap: (
        bitmap: Buffer,
        options: { width: number; height: number; scaleFactor: number },
      ) => ({ bitmap, ...options }),
    },
  };
  const focus = (window: FakeWindow | null) => (focusedWindow = window);
  const setDisplays = (next: typeof displays) => (displays = next);
  return {
    module,
    setDisplays,
    handlers,
    ipcListeners,
    windows,
    trays,
    notices,
    notifications,
    appMenus,
    popups,
    builtMenus,
    views,
    focus,
  };
}
type FakeElectron = ReturnType<typeof fakeElectron>;
type FakeWindow = FakeElectron['windows'][number];

/** prepare changes the fake before the main process loads. */
async function startMain(
  platform: NodeJS.Platform,
  root = tempRoot(),
  prepare?: (electron: FakeElectron) => void,
) {
  vi.stubEnv('PANTHEON_DATA_DIR', path.join(root, 'state'));
  const real = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...real, value: platform });
  cleanups.push(() => {
    Object.defineProperty(process, 'platform', real);
    vi.unstubAllEnvs();
    vi.doUnmock(ELECTRON);
    vi.resetModules();
  });
  const electron = fakeElectron(root);
  prepare?.(electron);
  vi.doMock(ELECTRON, () => ({ ...electron.module, default: electron.module }));
  vi.resetModules();
  await import('../../apps/desktop/src/main/index.js');
  await eventually(() => electron.windows.length > 0);
  // The tray builds its popover with the main window; tests reach it by name rather than by index.
  const popoverAt = electron.windows.findIndex((window) => window.options.frame === false);
  const [popover] = popoverAt < 0 ? [] : electron.windows.splice(popoverAt, 1);
  const call = (from: FakeWindow, channel: string, ...args: unknown[]) =>
    electron.handlers.get(channel)!(
      { sender: from.webContents, senderFrame: from.webContents.mainFrame },
      ...args,
    );
  const send = (from: FakeWindow, channel: string, ...args: unknown[]) =>
    electron.ipcListeners.get(channel)!(
      { sender: from.webContents, senderFrame: from.webContents.mainFrame },
      ...args,
    );
  const click = (label: string) => {
    const item = electron.appMenus
      .at(-1)!
      .flatMap((menu) => menu.submenu as MenuItemConstructorOptions[])
      .find((entry) => entry.label === label)!;
    (item.click as () => void)();
  };
  return { ...electron, main: electron.windows[0]!, popover: popover!, call, send, click };
}

const sessionRequest = { kind: 'session', project_id: 'alpha', session_id: 'alpha-login' };
const projectRequest = { kind: 'project', project_id: 'alpha' };

describe('app diagnostics', () => {
  it('reveals only the folders the daemon reports and refuses any other path', async () => {
    vi.doMock('../../apps/desktop/src/main/daemon.js', async (original) => {
      const actual = await original<typeof import('../../apps/desktop/src/main/daemon.js')>();
      const answers: Record<string, unknown> = {
        board: {
          projects: [{ id: 'alpha', roots: ['/work/alpha', '/work/alpha-docs'] }],
          workspaces: [
            { id: 'login', path: '/worktrees/alpha-login', source: '/work/alpha' },
            { id: 'inline', path: '/work/alpha-inline', source: '/work/alpha-source' },
          ],
        },
        'workspace.stale': { count: 0, worktree_root: '/worktrees' },
      };
      return {
        ...actual,
        DaemonBridge: class extends actual.DaemonBridge {
          watchBuilds() {
            return () => {};
          }
          async daemon() {
            return {
              ok: true as const,
              value: {
                url: 'http://127.0.0.1:1',
                version: '1.2.3',
                protocol_version: 1,
                started_here: false,
                data_dir: '/data/pantheon',
              },
            };
          }
          async query(method: string, params: Record<string, string | string[]> = {}) {
            if (method !== 'board' && params.project_id !== 'alpha')
              return { ok: false as const, error: { code: 'not_found', message: method } };
            return method in answers
              ? { ok: true as const, value: answers[method] }
              : { ok: false as const, error: { code: 'unknown_route', message: method } };
          }
        },
      };
    });
    cleanups.push(() => vi.doUnmock('../../apps/desktop/src/main/daemon.js'));
    const { main, call, module } = await startMain('darwin');
    const { value: logs } = (await call(main, 'pantheon:logsDir')) as { value: string };
    const shown = [
      logs,
      '/data/pantheon',
      '/work/alpha',
      '/work/alpha-docs',
      '/worktrees/alpha-login',
      '/work/alpha-source',
      '/worktrees',
    ];
    for (const target of shown)
      expect(await call(main, 'pantheon:revealPath', target)).toEqual({ ok: true, value: null });
    for (const target of ['/etc', '/work/alpha/src', '/data', '/Applications/Calculator.app'])
      expect(await call(main, 'pantheon:revealPath', target)).toMatchObject({
        ok: false,
        error: { code: 'path_refused' },
      });
    expect(module.shell.showItemInFolder.mock.calls).toEqual(shown.map((target) => [target]));
  });

  it('refuses diagnostics from strangers and subframes without consuming a crash', async () => {
    const { main, handlers, call } = await startMain('darwin');
    main.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 9 });
    for (const channel of [
      'pantheon:appInfo',
      'pantheon:logsDir',
      'pantheon:lastCrash',
      'pantheon:exportDiagnostics',
      'pantheon:daemonStarting',
    ]) {
      for (const sender of [
        { sender: {}, senderFrame: {} },
        { sender: main.webContents, senderFrame: {} },
      ])
        expect(await handlers.get(channel)!(sender)).toMatchObject({
          ok: false,
          error: { code: 'forbidden_sender' },
        });
    }
    expect(await call(main, 'pantheon:lastCrash')).toEqual({
      ok: true,
      value: { reason: 'crashed', exit_code: 9 },
    });
  });
});

describe('renderer crash recovery', () => {
  it.each(['crashed', 'killed', 'oom', 'abnormal-exit', 'launch-failed', 'integrity-failure'])(
    'reloads after %s and returns its details once only to that window',
    async (reason) => {
      const { main, call, windows } = await startMain('darwin');
      await call(main, 'pantheon:openWindow', sessionRequest);
      const session = windows[1]!;
      expect(await call(session, 'pantheon:lastCrash')).toEqual({ ok: true, value: null });
      session.webContents.emit('render-process-gone', {}, { reason, exitCode: 9 });
      expect(session.webContents.reload).toHaveBeenCalledTimes(1);
      expect(main.webContents.reload).not.toHaveBeenCalled();
      expect(await call(main, 'pantheon:lastCrash')).toEqual({ ok: true, value: null });
      expect(await call(session, 'pantheon:lastCrash')).toEqual({
        ok: true,
        value: { reason, exit_code: 9 },
      });
      expect(await call(session, 'pantheon:lastCrash')).toEqual({ ok: true, value: null });
    },
  );
});

describe('window registry', () => {
  it('trusts the page of every open window and stops trusting a closed one', async () => {
    const electron = await startMain('darwin');
    const { main, call } = electron;
    expect(await call(main, 'pantheon:openWindow', sessionRequest)).toEqual({
      ok: true,
      value: null,
    });
    const session = electron.windows[1]!;
    expect(await call(session, 'pantheon:setAlwaysOnTop', true)).toEqual({ ok: true, value: null });
    expect([main.onTop, session.onTop]).toEqual([false, true]);
    expect(await call(main, 'pantheon:setAlwaysOnTop', 'yes')).toMatchObject({
      ok: false,
      error: { code: 'invalid_input' },
    });
    const stranger = { sender: {}, senderFrame: {} };
    expect(await electron.handlers.get('pantheon:setAlwaysOnTop')!(stranger, true)).toMatchObject({
      ok: false,
      error: { code: 'forbidden_sender' },
    });
    expect(session.close()).toBe(true);
    expect(await call(session, 'pantheon:setAlwaysOnTop', false)).toMatchObject({
      ok: false,
      error: { code: 'forbidden_sender' },
    });
    expect(await call(main, 'pantheon:setAlwaysOnTop', true)).toEqual({ ok: true, value: null });
  });
});

describe('session and project windows', () => {
  it('runs acceptance windows offscreen and blocks native UI actions', async () => {
    vi.stubEnv('PANTHEON_ALLOW_FIXTURE', '1');
    const argv = process.argv;
    process.argv = [...argv, '--pantheon-offscreen-acceptance'];
    cleanups.push(() => {
      process.argv = argv;
    });
    const electron = await startMain('darwin');
    const { main, call, send, windows, module } = electron;
    expect(module.app.setActivationPolicy).toHaveBeenCalledWith('accessory');
    await call(main, 'pantheon:openWindow', sessionRequest);
    send(windows[1]!, 'pantheon:ready');
    await call(main, 'pantheon:openWindow', sessionRequest);
    await call(main, 'pantheon:revealMain');
    expect(windows).toHaveLength(2);
    for (const window of windows) {
      Object.assign(window.webContents, { isOffscreen: () => true });
      expect(window.options).toMatchObject({
        show: false,
        focusable: false,
        webPreferences: { offscreen: true, backgroundThrottling: false },
      });
      expect([window.shown, window.focused]).toEqual([0, 0]);
    }
    expect(await call(main, 'pantheon:acceptanceOffscreen')).toEqual({ ok: true, value: true });
    electron.focus(windows[1]!);
    expect(await call(main, 'pantheon:acceptanceOffscreen')).toEqual({ ok: true, value: false });
    electron.focus(null);
    windows[1]!.visible = true;
    expect(await call(main, 'pantheon:acceptanceOffscreen')).toEqual({ ok: true, value: false });
    windows[1]!.visible = false;
    expect(electron.trays).toHaveLength(0);
    await call(main, 'pantheon:notify', { title: 'Test', body: 'Test notification' });
    expect(electron.notices).toHaveLength(0);
    for (const [channel, arg] of [
      ['pantheon:chooseDirectories'],
      ['pantheon:openLink', 'https://example.com'],
      ['pantheon:openPrivacySettings', 'microphone'],
      ['pantheon:revealPath', '/tmp'],
    ])
      expect(await call(main, channel!, arg)).toMatchObject({
        ok: false,
        error: { code: 'native_ui_unavailable' },
      });
    expect(module.dialog.showOpenDialog).not.toHaveBeenCalled();
    expect(module.shell.showItemInFolder).not.toHaveBeenCalled();
  });

  it('opens one window per session and per project and focuses it when asked again', async () => {
    const electron = await startMain('darwin');
    const { main, call } = electron;
    await call(main, 'pantheon:openWindow', sessionRequest);
    expect(electron.windows).toHaveLength(2);
    const session = electron.windows[1]!;
    expect(session.options).toMatchObject({
      width: 760,
      height: 620,
      minWidth: 480,
      minHeight: 360,
      ...windowChrome('darwin', titleBarOverlay(false)),
    });
    expect(session.loaded[0]![1]).toEqual({ query: sessionRequest });
    expect(session.focused).toBe(0);

    await call(main, 'pantheon:openWindow', sessionRequest);
    expect([session.shown, session.focused]).toEqual([0, 0]);
    electron.send(session, 'pantheon:ready');
    expect(await call(main, 'pantheon:openWindow', sessionRequest)).toEqual({
      ok: true,
      value: null,
    });
    expect(electron.windows).toHaveLength(2);
    expect([session.shown, session.focused]).toEqual([2, 1]);

    await call(session, 'pantheon:openWindow', projectRequest);
    const project = electron.windows[2]!;
    electron.send(project, 'pantheon:ready');
    await call(main, 'pantheon:openWindow', projectRequest);
    expect(electron.windows).toHaveLength(3);
    expect(project.options).toMatchObject({ width: 1280, height: 800, minWidth: 1100 });
    expect(project.loaded[0]![1]).toEqual({ query: projectRequest });
    expect(project.focused).toBe(1);

    await call(main, 'pantheon:openWindow', { ...sessionRequest, session_id: 'alpha-billing' });
    expect(electron.windows).toHaveLength(4);
    session.close();
    await call(main, 'pantheon:openWindow', sessionRequest);
    expect(electron.windows).toHaveLength(5);

    for (const request of [
      { kind: 'session', project_id: 'alpha' },
      { kind: 'project', project_id: '' },
      { kind: 'main' },
      null,
    ])
      expect(await call(main, 'pantheon:openWindow', request)).toMatchObject({
        ok: false,
        error: { code: 'invalid_input' },
      });
    expect(electron.windows).toHaveLength(5);
  });
});
describe('tray icon', () => {
  it('shows the waiting count from the badge, blank at 0, and goes when turned off', async () => {
    const electron = await startMain('darwin');
    const { main, call } = electron;
    expect(electron.trays).toHaveLength(1);
    const tray = electron.trays[0]!;
    expect(tray.title).toBe('');
    await call(main, 'pantheon:badge', 3);
    expect(tray.title).toBe('3');
    await call(main, 'pantheon:badge', 0);
    expect(tray.title).toBe('');
    await call(main, 'pantheon:badge', 2);

    await call(main, 'pantheon:setShellPrefs', { show_tray_icon: false });
    expect(tray.destroyed).toBe(true);
    await call(main, 'pantheon:setShellPrefs', { show_tray_icon: true });
    expect(electron.trays).toHaveLength(2);
    expect(electron.trays[1]!.title).toBe('2');
  });
});

describe('quit requests', () => {
  const stopDaemon = vi.fn(async () => {});
  beforeEach(() => {
    stopDaemon.mockClear();
    vi.doMock('../../apps/desktop/src/main/daemon.js', async (original) => {
      const actual = await original<typeof import('../../apps/desktop/src/main/daemon.js')>();
      return {
        ...actual,
        DaemonBridge: class extends actual.DaemonBridge {
          stopDaemon = stopDaemon;
        },
      };
    });
    cleanups.push(() => vi.doUnmock('../../apps/desktop/src/main/daemon.js'));
  });

  it('keeps a live main window open until its page confirms quit, then stops the daemon', async () => {
    const { module, main, call } = await startMain('darwin');
    module.app.quit();
    expect(module.app.quits).toBe(0);
    expect(main.webContents.sent).toEqual([['pantheon:quit-request', null]]);
    expect(main.close()).toBe(false);
    expect(await call(main, 'pantheon:confirmQuit')).toEqual({ ok: true, value: null });
    expect(stopDaemon).toHaveBeenCalledOnce();
    await eventually(() => module.app.exits === 1);
    expect(main.close()).toBe(true);
  });

  it.each([
    [0, 1, 0],
    [1, 0, 1],
    [2, 0, 0],
  ])(
    'answers the running-sessions question %i with %i daemon stops and %i plain quits',
    async (response, stops, quits) => {
      const { module, main, call } = await startMain('darwin');
      module.dialog.showMessageBox.mockResolvedValueOnce({ response, checkboxChecked: false });
      module.app.quit();
      const question = { message: 'm', detail: '', stop: 's', quit: 'q', cancel: 'c' };
      expect(await call(main, 'pantheon:askQuit', question)).toEqual({ ok: true, value: null });
      expect(module.dialog.showMessageBox.mock.calls.at(-1)![1]).toMatchObject({
        buttons: ['s', 'q', 'c'],
        defaultId: 0,
        cancelId: 2,
      });
      expect(stopDaemon).toHaveBeenCalledTimes(stops);
      expect(module.app.quits).toBe(quits);
    },
  );
});

describe('mini window', () => {
  const isMini = (window: FakeWindow) =>
    (window.loaded[0]?.[1] as { query?: { kind?: string } } | undefined)?.query?.kind === 'mini';
  const settings = (electron: FakeElectron) =>
    JSON.parse(
      readFileSync(path.join(electron.module.app.getPath('userData'), 'settings.json'), 'utf8'),
    );

  it('opens one frameless bar above other windows at the bottom right, shows it without focus and records the switch', async () => {
    const electron = await startMain('darwin');
    const { main, call, send, handlers } = electron;
    expect(await call(main, 'pantheon:miniWindowShown')).toEqual({ ok: true, value: false });
    expect(electron.windows.some(isMini)).toBe(false);
    expect(await call(main, 'pantheon:setMiniWindow', true)).toEqual({ ok: true, value: null });
    const minis = electron.windows.filter(isMini);
    expect(minis).toHaveLength(1);
    const mini = minis[0]!;
    expect(mini.options).toMatchObject({
      x: 1600 - 360 - 16,
      y: 1000 - 40 - 16,
      width: 360,
      height: 40,
      frame: false,
      resizable: false,
      skipTaskbar: true,
      show: false,
    });
    expect([mini.onTop, mini.onTopLevel, mini.allWorkspaces]).toEqual([true, 'floating', true]);
    send(mini, 'pantheon:ready');
    expect([mini.shown, mini.focused]).toEqual([1, 0]);
    mini.emit('blur');
    expect(mini.hidden).toBe(0);
    expect(await call(main, 'pantheon:setMiniWindow', true)).toEqual({ ok: true, value: null });
    expect(electron.windows.filter(isMini)).toHaveLength(1);
    expect(await call(mini, 'pantheon:miniWindowShown')).toEqual({ ok: true, value: true });
    expect(settings(electron)).toMatchObject({ mini_window: true });
    expect(((await call(main, 'pantheon:shellPrefs')) as any).value.mini_window).toBe(true);

    expect(await call(main, 'pantheon:setMiniWindow', 'yes')).toMatchObject({
      ok: false,
      error: { code: 'invalid_input' },
    });
    expect(
      await handlers.get('pantheon:setMiniWindow')!({ sender: {}, senderFrame: {} }, false),
    ).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } });
    expect(await call(main, 'pantheon:setShellPrefs', { mini_window: false })).toMatchObject({
      ok: false,
      error: { code: 'invalid_input' },
    });
    expect(await call(main, 'pantheon:setMiniWindow', false)).toEqual({ ok: true, value: null });
    expect(await call(mini, 'pantheon:miniWindowShown')).toMatchObject({ ok: false });
    expect(await call(main, 'pantheon:miniWindowShown')).toEqual({ ok: true, value: false });
    expect(settings(electron)).toMatchObject({ mini_window: false });
  });
});

describe('page permissions', () => {
  it('lets the windows write the clipboard and denies them every other permission', async () => {
    const { module } = await startMain('darwin');
    const { requestHandler, checkHandler } = module.session.defaultSession;
    expect(requestHandler).toBeDefined();
    const answer = vi.fn();
    requestHandler!({}, 'media', answer, {});
    requestHandler!({}, 'clipboard-sanitized-write', answer, {});
    expect(answer.mock.calls).toEqual([[false], [true]]);
    expect(checkHandler!({}, 'media', 'pantheon-app://page', {})).toBe(false);
    expect(checkHandler!({}, 'clipboard-sanitized-write', 'file://', {})).toBe(true);
  });
});

describe('MCP App frames', () => {
  it('lets an app page frame the https origins its policy names and keeps every other frame navigation blocked', async () => {
    const { main, call, windows } = await startMain('darwin');
    const page = (
      (await call(main, 'pantheon:appServe', {
        html: 'app',
        csp: { frameDomains: ['https://player.example.com'] },
      })) as { value: string }
    ).value;
    const plain = ((await call(main, 'pantheon:appServe', { html: 'plain' })) as { value: string })
      .value;
    await call(main, 'pantheon:openWindow', sessionRequest);
    const stopped = (window: FakeWindow, url: string, parent: string | null) => {
      const event = {
        url,
        isMainFrame: false,
        frame: { parent: parent === null ? null : { url: parent } },
        preventDefault: vi.fn(),
      };
      window.webContents.emit('will-frame-navigate', event);
      return event.preventDefault.mock.calls.length > 0;
    };
    expect(stopped(main, 'https://player.example.com/embed/1', page)).toBe(false);
    expect(stopped(main, 'https://other.example.com/', page)).toBe(true);
    expect(stopped(main, 'http://player.example.com/', page)).toBe(true);
    expect(stopped(main, 'https://player.example.com/', plain)).toBe(true);
    expect(stopped(main, 'https://player.example.com/', 'file:///renderer/index.html')).toBe(true);
    expect(stopped(main, 'https://player.example.com/', null)).toBe(true);
    expect(stopped(windows[1]!, 'https://player.example.com/', page)).toBe(true);
  });
});
