import { afterEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Store } from '@pantheon/store';
import type { Principal } from '@pantheon/protocol';
import type { ControlContext } from '../../packages/control/src/context.js';
import {
  listDevices,
  parseDeviceProbe,
  removeDevice,
  saveDevice,
  sshConfigHosts,
} from '../../packages/control/src/devices.js';
import { user } from '../helpers.js';

const roots: string[] = [];
const stores: Store[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function context(): ControlContext {
  const cache = path.resolve('node_modules/.cache');
  mkdirSync(cache, { recursive: true });
  const root = mkdtempSync(path.join(cache, 'devices-'));
  roots.push(root);
  const store = new Store(path.join(root, 'control.sqlite'));
  stores.push(store);
  return {
    userConfigDir: root,
    store,
    devices: new Map(),
  } as unknown as ControlContext;
}
const unreachable = () => [
  '/bin/sh',
  '-c',
  'echo "ssh: connect to host build-box" >&2; exit 255 #',
];

it('parses a macOS probe', () => {
  const output = [
    'os=macos',
    'os_version=26.1',
    'cpus=12',
    'memory_bytes=38654705664',
    'load_1m=2.41',
    'arch=arm64',
    'home=/Users/builder',
    'path=/Users/builder/.local/bin:/opt/homebrew/bin:/usr/bin:/bin',
    'runtime.claude=/Users/builder/.local/bin/claude\t2.1.0 (Claude Code)\t0',
    'tool.git=git version 2.50.1 (Apple Git-155)',
    'tool.node=v24.3.0',
    'label.xcode=1',
    'shell=zsh',
  ].join('\n');
  expect(parseDeviceProbe(output)).toEqual({
    os: 'macos',
    os_version: '26.1',
    cpus: 12,
    memory_bytes: 38654705664,
    load_1m: 2.41,
    arch: 'arm64',
    home: '/Users/builder',
    path: '/Users/builder/.local/bin:/opt/homebrew/bin:/usr/bin:/bin',
    runtimes: {
      claude: {
        binary: '/Users/builder/.local/bin/claude',
        version: '2.1.0 (Claude Code)',
        logged_in: false,
      },
    },
    tools: { git: 'git version 2.50.1 (Apple Git-155)', node: 'v24.3.0' },
    labels: ['xcode'],
  });
});

it('saves a device, lists it after this machine and removes it', async () => {
  const ctx = context();
  const saved = await saveDevice(
    ctx,
    user,
    { id: 'build-box', ssh: 'build-box', note: 'GPU box' },
    unreachable,
  );
  expect(saved).toMatchObject({ online: false, error: 'ssh: connect to host build-box' });
  const config = JSON.parse(readFileSync(path.join(ctx.userConfigDir!, 'config.json'), 'utf8'));
  expect(config.devices).toEqual({
    'build-box': { ssh: 'build-box', note: 'GPU box' },
  });
  const listed = listDevices(ctx);
  expect(listed.map((device) => device.id)).toEqual(['local', 'build-box']);
  expect(listed[1]).toMatchObject({
    name: 'build-box',
    ssh: 'build-box',
    note: 'GPU box',
    labels: [],
    online: false,
  });
  removeDevice(ctx, user, 'build-box');
  expect(listDevices(ctx).map((device) => device.id)).toEqual(['local']);
});

it('refuses to remove a device or change its SSH target while a session keeps a worktree on it', async () => {
  const ctx = context();
  await saveDevice(ctx, user, { id: 'build-box', ssh: 'build-box' }, unreachable);
  ctx.store.insert('workspaces', { id: 'w1', revision: 1, path: '/w1' });
  ctx.store.insert('sessions', {
    id: 's1',
    revision: 1,
    device_id: 'build-box',
    workspace_id: 'w1',
  });
  const busy = expect.objectContaining({ code: 'resource_busy' });
  expect(() => removeDevice(ctx, user, 'build-box')).toThrow(busy);
  expect(() =>
    saveDevice(ctx, user, { id: 'build-box', ssh: 'builder@other-box' }, unreachable),
  ).toThrow(busy);
  await saveDevice(ctx, user, { id: 'build-box', ssh: 'build-box', note: 'GPU box' }, unreachable);

  ctx.store.update('workspaces', { id: 'w1', revision: 1, path: '/w1', removed_at: 1 }, 1);
  removeDevice(ctx, user, 'build-box');
  expect(listDevices(ctx).map((device) => device.id)).toEqual(['local']);
});

it('refuses to save a device for a session principal', () => {
  const writer: Principal = {
    id: 'writer',
    role: 'writer',
    session_id: 'session',
    project_id: 'p',
  };
  expect(() =>
    saveDevice(context(), writer, { id: 'build-box', ssh: 'build-box' }, unreachable),
  ).toThrow(expect.objectContaining({ code: 'permission_denied' }));
});

function sshConfig(files: Record<string, string>): string {
  const directory = path.join(context().userConfigDir!, 'ssh');
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
    writeFileSync(path.join(directory, name), text);
  }
  return path.join(directory, 'config');
}

it('lists the named hosts of an SSH config with their host name and user', () => {
  const file = sshConfig({
    config: [
      '# Build machines',
      'Host studio',
      '  HostName studio.lan',
      '  User builder',
      '',
      'Host *.corp !legacy ws ws-?',
      '  hostname=10.0.0.2',
      'Host *',
      '  ServerAliveInterval 30',
      'Match host other',
      '  User someone',
      'Include config.d/*',
      'Host studio',
      '  User later',
    ].join('\n'),
    'config.d/pi': 'Host pi5\n  HostName pi5.lan\nInclude nested\n',
    nested: 'Host deeper\n',
  });
  expect(sshConfigHosts(file)).toEqual([
    { host: 'studio', hostname: 'studio.lan', user: 'builder' },
    { host: 'ws', hostname: '10.0.0.2' },
    { host: 'pi5', hostname: 'pi5.lan' },
  ]);
  expect(sshConfigHosts(path.join(path.dirname(file), 'missing'))).toEqual([]);
});
