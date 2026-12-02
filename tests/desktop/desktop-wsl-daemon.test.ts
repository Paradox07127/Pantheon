import { afterEach, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PROTOCOL_VERSION } from '@pantheon/protocol';
import {
  DaemonBridge,
  INSTALL_RUNTIME_SCRIPT,
  MANIFEST_SEPARATOR,
  MANIFEST_START,
  READ_MANIFEST_SCRIPT,
} from '../../apps/desktop/src/main/daemon.js';
import { type RunWsl } from '../../apps/desktop/src/main/wsl.js';

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn() };
});

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.mocked(spawn).mockReset();
});
function tempRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-wsl-daemon-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const archive = 'C:\\Program Files\\Pantheon\\resources\\linux-runtime.tar.gz';
const desktopDataDir = 'C:\\Users\\ada\\AppData\\Roaming\\Pantheon Desktop';
const runtime = '/home/ada/.local/share/pantheon/runtime/0.2.0';
const data = '/home/ada/.local/share/pantheon/data';
const daemonLine = `${runtime}/node/bin/node ${runtime}/daemon/dist/main.js --data-dir ${data}`;
const token = 'secret-token';

/** A daemon stand-in on loopback, which a Windows app reaches the same way as one in WSL. */
async function server() {
  const http = createServer((request, response) => {
    if (request.url === '/health')
      return response.end(JSON.stringify({ version: '0.2.0', protocol_version: PROTOCOL_VERSION }));
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.statusCode = 401;
      return response.end(JSON.stringify({ error: 'unauthorized' }));
    }
    if (request.url?.startsWith('/v1/board'))
      return response.end(JSON.stringify({ sessions: [], projects: [], workspaces: [] }));
    response.end('{}');
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => http.close(() => resolve())));
  return `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
}

/** Answers the bridge's wsl.exe calls as a distro whose daemon runs while `state.pid` is set. */
async function distro(state: { pid: number | undefined; next: number }) {
  const url = await server();
  const run = vi.fn<RunWsl>(async (_file, args, input) => {
    const command = args.slice(args.indexOf('--exec') + 1);
    if (input === INSTALL_RUNTIME_SCRIPT)
      return Buffer.from(`Welcome to Ubuntu\n${runtime}\n${data}\n`);
    if (input === READ_MANIFEST_SCRIPT) {
      if (state.pid === undefined) throw new Error('cat: daemon.json: No such file or directory');
      const manifest = { pid: state.pid, url, token_file: `${data}/user.token` };
      return Buffer.from(
        `${MANIFEST_START}\n${JSON.stringify(manifest, null, 2)}\n\n${MANIFEST_SEPARATOR}\n${token}\n`,
      );
    }
    if (command[0] === 'ps' && Number(command.at(-1)) === state.pid)
      return Buffer.from(`${daemonLine}\n`);
    if (command[0] === 'kill' && Number(command.at(-1)) === state.pid) {
      if (command[1] === '-TERM') state.pid = undefined;
      return Buffer.from('');
    }
    throw new Error(`exit status 1: ${command.join(' ')}`);
  });
  vi.mocked(spawn).mockImplementation((() => {
    const child = Object.assign(new EventEmitter(), { pid: 70000, unref: vi.fn() });
    setImmediate(() => {
      child.emit('spawn');
      state.pid = state.next++;
    });
    return child;
  }) as unknown as typeof spawn);
  const root = tempRoot();
  const logFile = path.join(root, 'logs/daemon.log');
  const bridge = new DaemonBridge({
    directory: path.join(root, 'state'),
    packaged: true,
    repo: root,
    logFile,
    wsl: {
      distro: 'Ubuntu',
      runtimeArchive: archive,
      runtimeVersion: '0.2.0',
      desktopDataDir,
      run,
    },
  });
  return { bridge, run, url, logFile };
}

it('installs the runtime from the Windows archive, then starts the daemon in a wsl.exe that outlives the app', async () => {
  const { bridge, run, url } = await distro({ pid: undefined, next: 4242 });
  expect(await bridge.daemon()).toEqual({
    ok: true,
    value: {
      url,
      version: '0.2.0',
      protocol_version: PROTOCOL_VERSION,
      started_here: true,
      data_dir: data,
    },
  });
  expect(run.mock.calls[0]).toEqual([
    'wsl.exe',
    ['-d', 'Ubuntu', '--exec', 'bash', '-l', '-s', '--', archive, '0.2.0'],
    INSTALL_RUNTIME_SCRIPT,
  ]);
  expect(run.mock.calls.filter((call) => call[2] === INSTALL_RUNTIME_SCRIPT)).toHaveLength(1);
  expect(run).toHaveBeenCalledWith(
    'wsl.exe',
    ['-d', 'Ubuntu', '--exec', 'bash', '-l', '-s', '--', data],
    READ_MANIFEST_SCRIPT,
  );
  expect(spawn).toHaveBeenCalledTimes(1);
  const [file, args, options] = vi.mocked(spawn).mock.calls[0]! as unknown as [
    string,
    string[],
    Record<string, unknown>,
  ];
  expect(file).toBe('wsl.exe');
  expect(args.slice(0, 5)).toEqual(['-d', 'Ubuntu', '--exec', 'bash', '-lc']);
  expect(args.slice(6)).toEqual([
    `${runtime}/node/bin/node`,
    `${runtime}/daemon/dist/main.js`,
    data,
    desktopDataDir,
    `${runtime}/cli/dist/index.js`,
    ...(process.env.PANTHEON_ALLOW_FIXTURE === '1' ? ['--allow-fixture'] : []),
  ]);
  expect(options).toMatchObject({ detached: true, windowsHide: true });
  const child = vi.mocked(spawn).mock.results[0]!.value as { unref: () => void };
  expect(child.unref).toHaveBeenCalled();
});

it('stops the daemon for a reload with kill inside the distro, never a Windows process.kill', async () => {
  const { bridge, run, logFile } = await distro({ pid: 4242, next: 4243 });
  const kill = vi.spyOn(process, 'kill');
  await bridge.reloadDaemon();
  expect(kill).not.toHaveBeenCalled();
  const calls = run.mock.calls.map(([file, args]) => [file, args]);
  expect(calls).toContainEqual([
    'wsl.exe',
    ['-d', 'Ubuntu', '--exec', 'ps', '-ww', '-o', 'command=', '-p', '4242'],
  ]);
  expect(calls).toContainEqual(['wsl.exe', ['-d', 'Ubuntu', '--exec', 'kill', '-TERM', '4242']]);
  expect(calls).toContainEqual(['wsl.exe', ['-d', 'Ubuntu', '--exec', 'kill', '-0', '4242']]);
  expect(readFileSync(logFile, 'utf8')).toContain('daemon reloaded: pid 4242 stopped');
  expect(bridge.startedPid).toBe(4243);
});

it('leaves a distro process alone whose command line is not the daemon it starts', async () => {
  const { bridge, run } = await distro({ pid: 4242, next: 5000 });
  const answer = run.getMockImplementation()!;
  run.mockImplementation(async (file, args, input) =>
    args.includes('ps') ? Buffer.from('/usr/bin/python3 server.py\n') : answer(file, args, input),
  );
  await bridge.reloadDaemon();
  expect(run.mock.calls.some((call) => call[1].includes('ps'))).toBe(true);
  expect(run.mock.calls.some((call) => call[1].includes('kill'))).toBe(false);
});
