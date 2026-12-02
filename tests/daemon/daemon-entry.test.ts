import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const mock = vi.hoisted(() => ({
  exec: vi.fn(),
  start: vi.fn(),
  oneShot: vi.fn(),
  constructed: [] as unknown[][],
  home: '',
}));
vi.mock('node:child_process', () => ({
  execFile: (...args: unknown[]) => (mock.exec(...args), {}),
}));
vi.mock('node:os', async (actual) => {
  const real = await actual<typeof import('node:os')>();
  const homedir = () => mock.home;
  return { ...real, homedir, default: { ...real, homedir } };
});
vi.mock('node:util', async (actual) => ({
  ...(await actual<object>()),
  parseArgs: () => ({ values: { 'data-dir': '/test-state' } }),
}));
vi.mock('@pantheon/adapters', async () => ({
  acpProfiles: (await import('../../packages/adapters/src/acp-profiles.js')).acpProfiles,
  AcpAdapter: class {
    constructor(...args: unknown[]) {
      mock.constructed.push(['acp', ...args]);
    }
  },
  nativeEnvironment: () => ({ PATH: '/stub' }),
  withInstallFolders: (PATH: string) => PATH,
  readVersion: (await import('../../packages/adapters/src/preflight.js')).readVersion,
  ClaudeAdapter: class {
    constructor(...args: unknown[]) {
      mock.constructed.push(['claude', ...args]);
    }
  },
  CodexAdapter: class {
    constructor(...args: unknown[]) {
      mock.constructed.push(['codex', ...args]);
    }
  },
  OpencodeAdapter: class {
    constructor(...args: unknown[]) {
      mock.constructed.push(['opencode', ...args]);
    }
  },
  nativeRuntimes: ['claude', 'codex', 'opencode'],
  FixtureAdapter: class {},
  claudeOneShot: mock.oneShot,
}));
vi.mock('@pantheon/control', async () => ({
  runtimeConfig: (await import('../../packages/control/dist/user-config.js')).runtimeConfig,
}));
vi.mock('../../apps/daemon/src/index.js', () => ({ startDaemon: mock.start }));
beforeEach(() => {
  mock.home = mkdtempSync(path.join(os.tmpdir(), 'pantheon-entry-home-'));
  mock.constructed.length = 0;
  mock.exec.mockReset();
  mock.start.mockReset();
  vi.resetModules();
  mock.start.mockResolvedValue({ url: 'http://daemon', control: { on() {} } });
  vi.spyOn(process, 'on').mockReturnValue(process);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(mock.home, { recursive: true, force: true });
});
it('registers installed ACP profiles and skips a missing binary', async () => {
  mock.exec.mockImplementation((binary, _args, _options, callback) => {
    callback(binary === 'agy' ? new Error('missing') : null, `${binary}-version\n`);
  });
  await import('../../apps/daemon/src/main.js');
  expect(mock.constructed).toContainEqual([
    'acp',
    expect.objectContaining({
      name: 'grok',
      profile: expect.objectContaining({ binary: 'grok' }),
      version: 'grok-version',
    }),
  ]);
  expect(mock.constructed).toContainEqual([
    'acp',
    expect.objectContaining({
      name: 'dsh',
      profile: expect.objectContaining({ binary: 'dsh' }),
      version: 'dsh-version',
    }),
  ]);
  expect(mock.constructed).toContainEqual([
    'acp',
    expect.objectContaining({
      name: 'muse',
      profile: expect.objectContaining({ binary: 'muse' }),
      version: 'muse-version',
    }),
  ]);
  expect(mock.constructed.filter(([kind]) => kind === 'acp')).toHaveLength(22);
  expect(mock.start.mock.calls[0]![0].adapters).toHaveLength(25);
});
