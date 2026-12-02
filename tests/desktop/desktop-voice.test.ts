import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { readShellPrefsPatch } from '../../apps/desktop/src/main/settings.js';
import type { VoiceEvent } from '@pantheon/protocol';
import { VoiceRecognizer } from '../../apps/desktop/src/main/voice.js';
import { eventually } from '../helpers.js';

const ELECTRON = '../../apps/desktop/node_modules/electron/index.js';
type Handler = (...args: any[]) => unknown;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function tempRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-voice-test-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/**
 * Writes an engine that speaks the engine contract and logs what happens to it in <root>/engine.log.
 * With --file it gives the file's text as final; else it runs body with out, lines and log in scope.
 */
function fakeEngine(
  root: string,
  body: string,
  name = 'engine',
): { engine: string; log: () => string[] } {
  const engine = path.join(root, name);
  const logFile = path.join(root, 'engine.log');
  writeFileSync(
    engine,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const log = (line) => fs.appendFileSync(${JSON.stringify(logFile)}, line + '\\n');
const out = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
log('start ' + args.join(' '));
process.on('SIGTERM', () => {
  log('terminated');
  process.exit(143);
});
if (arg('--file')) {
  out({ type: 'ready' });
  out({ type: 'final', text: fs.readFileSync(arg('--file'), 'utf8') });
  process.exit(0);
}
fs.writeFileSync(arg('--record'), 'recorded words');
const lines = require('node:readline').createInterface({ input: process.stdin });
${body}
`,
  );
  chmodSync(engine, 0o755);
  const log = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n') : []);
  return { engine, log };
}

const dictation = `
out({ type: 'ready' });
process.stdout.write('not json\\n');
out({ type: 'level', value: 7 });
out({ type: 'partial' });
out({ type: 'error', code: 'mystery', message: 'unknown' });
out({ type: 'level', value: 0.42 });
out({ type: 'partial', text: 'hello', extra: true });
lines.on('line', (line) => {
  if (line !== 'stop') return;
  out({ type: 'final', text: 'hello world' });
  process.exit(0);
});
`;

/** The --record path of the engine's nth start in its log. */
const recordOf = (log: string[], nth = 0) => {
  const start = log.filter((line) => line.startsWith('start '))[nth]!.split(' ');
  return start[start.indexOf('--record') + 1]!;
};

describe('voice recognizer', () => {
  it('hands the events over in order, drops lines outside the contract, and gives final after stop', async () => {
    const root = tempRoot();
    const { engine, log } = fakeEngine(root, dictation);
    const voice = new VoiceRecognizer();
    cleanups.push(() => voice.cancel());
    const events: VoiceEvent[] = [];
    voice.start(engine, 'zh-CN', (event) => events.push(event));
    await eventually(() => events.some((event) => event.type === 'partial'));
    const recording = recordOf(log());
    expect(log()[0]).toBe(`start --locale zh-CN --record ${recording}`);
    expect(path.dirname(recording)).toBe(os.tmpdir());
    voice.stop();
    await eventually(() => events.some((event) => event.type === 'final'));
    await sleep(100);
    expect(events).toEqual([
      { type: 'ready' },
      { type: 'level', value: 0.42 },
      { type: 'partial', text: 'hello' },
      { type: 'final', text: 'hello world' },
    ]);
    expect(existsSync(recording)).toBe(false);
  });
});

describe('voice settings', () => {
  it('lets a page clear the engine and refuses any engine path from it', () => {
    expect(readShellPrefsPatch({ voice_engine: null, voice_input: false })).toEqual({
      voice_engine: null,
      voice_input: false,
    });
    for (const patch of [
      { voice_engine: '/opt/engine' },
      { voice_engine: 'bin/engine' },
      { voice_engine: 3 },
      { voice_engine: false },
      { voice_input: 'yes' },
    ])
      expect(readShellPrefsPatch(patch)).toBeNull();
  });
});

/** Records listeners by name and calls them on emit. */
class Emitter {
  listeners = new Map<string, Handler[]>();
  on(name: string, fn: Handler) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]);
    return this;
  }
  once(name: string, fn: Handler) {
    return this.on(name, fn);
  }
  emit(name: string, ...args: unknown[]) {
    for (const fn of this.listeners.get(name) ?? []) fn(...args);
  }
}

function fakeElectron(root: string) {
  const handlers = new Map<string, Handler>();
  const ipcListeners = new Map<string, Handler>();
  const windows: FakeWindow[] = [];
  /** The microphone permission; a prompt waits until the test answers it. */
  const microphone = {
    status: 'granted',
    answer: undefined as ((allowed: boolean) => void) | undefined,
  };
  class FakeContents extends Emitter {
    mainFrame = {};
    sent: unknown[][] = [];
    send(...args: unknown[]) {
      this.sent.push(args);
    }
    isLoading() {
      return false;
    }
    isDestroyed() {
      return false;
    }
    setWindowOpenHandler() {}
  }
  class FakeWindow extends Emitter {
    static getFocusedWindow() {
      return null;
    }
    webContents = new FakeContents();
    constructor(options: { frame?: boolean }) {
      super();
      // The tray's hidden popover is left out; these tests count the other windows.
      if (options.frame !== false) windows.push(this);
    }
    hidden = 0;
    show() {}
    focus() {}
    setIcon() {}
    hide() {
      this.hidden++;
    }
    maximize() {}
    isFullScreen() {
      return false;
    }
    isMaximized() {
      return false;
    }
    getNormalBounds() {
      return { x: 0, y: 0, width: 1200, height: 800 };
    }
    loadURL() {
      return Promise.resolve();
    }
    loadFile() {
      return Promise.resolve();
    }
    /** As Electron does: closed follows unless a close listener prevents it. */
    close() {
      const event = { prevented: false, preventDefault: () => (event.prevented = true) };
      this.emit('close', event);
      if (!event.prevented) this.emit('closed');
    }
  }
  const app = Object.assign(new Emitter(), {
    isPackaged: true,
    name: 'Pantheon',
    setPath() {},
    getPath: (name: string) => path.join(root, name),
    getAppPath: () => path.join(root, 'app'),
    getPreferredSystemLanguages: () => ['en-US'],
    whenReady: () => Promise.resolve(),
    getVersion: () => '1.2.3',
    setAboutPanelOptions() {},
    requestSingleInstanceLock: () => true,
    setAsDefaultProtocolClient() {},
    quit() {},
  });
  const workArea = { x: 0, y: 0, width: 1600, height: 1000 };
  const module = {
    app,
    BrowserWindow: FakeWindow,
    protocol: { registerSchemesAsPrivileged() {}, handle() {} },
    session: {
      defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} },
    },
    Notification: class extends Emitter {},
    dialog: {
      showOpenDialog: async () => ({ canceled: false, filePaths: [picked.engine] }),
    },
    powerMonitor: new Emitter(),
    nativeTheme: { shouldUseDarkColors: false, on() {} },
    shell: {},
    ipcMain: {
      handle: (channel: string, fn: Handler) => handlers.set(channel, fn),
      on: (channel: string, fn: Handler) => ipcListeners.set(channel, fn),
    },
    Menu: { buildFromTemplate: (template: unknown) => ({ template }), setApplicationMenu() {} },
    screen: { getAllDisplays: () => [{ workArea }], getPrimaryDisplay: () => ({ workArea }) },
    Tray: class extends Emitter {
      setTitle() {}
      setToolTip() {}
      setContextMenu() {}
      destroy() {}
    },
    nativeImage: {
      createFromBuffer: () => ({ setTemplateImage() {} }),
    },
    systemPreferences: {
      on() {},
      getMediaAccessStatus: () => microphone.status,
      askForMediaAccess: () =>
        new Promise<boolean>((resolve) => {
          microphone.answer = resolve;
        }),
    },
  };
  return { module, handlers, ipcListeners, windows, microphone };
}
type FakeWindow = ReturnType<typeof fakeElectron>['windows'][number];

/** The file the fake open dialog returns. */
const picked = { engine: '' };

async function startMain(platform: NodeJS.Platform, root: string) {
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
  vi.doMock(ELECTRON, () => ({ ...electron.module, default: electron.module }));
  vi.resetModules();
  await import('../../apps/desktop/src/main/index.js');
  await eventually(() => electron.windows.length === 1);
  const sender = (from: FakeWindow) => ({
    sender: from.webContents,
    senderFrame: from.webContents.mainFrame,
  });
  const call = (from: FakeWindow, channel: string, ...args: unknown[]) =>
    electron.handlers.get(channel)!(sender(from), ...args);
  const send = (from: FakeWindow, channel: string, ...args: unknown[]) =>
    electron.ipcListeners.get(channel)!(sender(from), ...args);
  const voiceEvents = (window: FakeWindow) =>
    window.webContents.sent.flatMap(([channel, event]) =>
      channel === 'pantheon:voice' ? [event as VoiceEvent] : [],
    );
  return { ...electron, main: electron.windows[0]!, call, send, voiceEvents };
}

describe('voice input in the main process', () => {
  it('runs the engine set, sends its events only to the page that started it, and cancels when that page closes', async () => {
    const root = tempRoot();
    const { engine, log } = fakeEngine(root, dictation);
    const electron = await startMain('darwin', root);
    const { main, call, send, voiceEvents } = electron;
    picked.engine = engine;
    await call(main, 'pantheon:chooseVoiceEngine');
    await call(main, 'pantheon:openWindow', {
      kind: 'session',
      project_id: 'alpha',
      session_id: 'alpha-login',
    });
    const session = electron.windows[1]!;
    send(session, 'pantheon:voiceStart', 'en');
    await eventually(() => voiceEvents(session).some((event) => event.type === 'partial'));
    expect(log()[0]).toMatch(/^start --locale en-US --record /);
    // Another page cannot end a recognition it did not start.
    send(main, 'pantheon:voiceCancel');
    await sleep(100);
    expect(log()).not.toContain('terminated');
    expect(voiceEvents(main)).toEqual([]);
    session.close();
    await eventually(() => log().includes('terminated'));
    expect(existsSync(recordOf(log()))).toBe(false);
  });
});
