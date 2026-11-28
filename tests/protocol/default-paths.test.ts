import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  defaultDataDirectory,
  defaultDesktopUserDataDirectory,
  resolveDataDirectory,
  resolveDesktopUserDataDirectory,
} from '@pantheon/protocol/paths';

const home = '/home/someone';

describe('default data directories', () => {
  it('keeps the Application Support folders on macOS', () => {
    expect(defaultDataDirectory('darwin', {}, '/Users/someone')).toBe(
      '/Users/someone/Library/Application Support/Pantheon',
    );
    expect(defaultDesktopUserDataDirectory('darwin', {}, '/Users/someone')).toBe(
      '/Users/someone/Library/Application Support/Pantheon Desktop',
    );
  });

  it('uses the XDG fallbacks on Linux when the XDG variables are unset', () => {
    expect(defaultDataDirectory('linux', {}, home)).toBe(
      '/home/someone/.local/share/pantheon/data',
    );
    expect(defaultDesktopUserDataDirectory('linux', {}, home)).toBe(
      '/home/someone/.config/Pantheon Desktop',
    );
  });

  it('follows XDG_DATA_HOME and XDG_CONFIG_HOME on Linux', () => {
    const env = { XDG_DATA_HOME: '/xdg/data', XDG_CONFIG_HOME: '/xdg/config' };
    expect(defaultDataDirectory('linux', env, home)).toBe('/xdg/data/pantheon/data');
    expect(defaultDesktopUserDataDirectory('linux', env, home)).toBe(
      '/xdg/config/Pantheon Desktop',
    );
  });

  it('takes the desktop folder from PANTHEON_DESKTOP_DATA_DIR on Linux', () => {
    const env = {
      PANTHEON_DESKTOP_DATA_DIR: '/mnt/c/Users/someone/AppData/Roaming/Pantheon Desktop',
      XDG_CONFIG_HOME: '/xdg/config',
    };
    expect(defaultDesktopUserDataDirectory('linux', env, home)).toBe(
      '/mnt/c/Users/someone/AppData/Roaming/Pantheon Desktop',
    );
  });
});

it('puts the desktop folder in APPDATA on Windows, as Electron does', () => {
  expect(
    defaultDesktopUserDataDirectory('win32', { APPDATA: '/c/Users/someone/AppData/Roaming' }, home),
  ).toBe('/c/Users/someone/AppData/Roaming/Pantheon Desktop');
});

describe('resolved data directories', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('resolves a relative data directory against the working directory', () => {
    vi.stubEnv('PANTHEON_DATA_DIR', 'scenario/state');
    expect(resolveDataDirectory()).toBe(path.resolve('scenario/state'));
    expect(resolveDataDirectory('given/state')).toBe(path.resolve('given/state'));
  });

  it('keeps desktop data inside PANTHEON_DATA_DIR and in the default folder without it', () => {
    vi.stubEnv('PANTHEON_DATA_DIR', '/scenario/state');
    expect(resolveDesktopUserDataDirectory()).toBe('/scenario/state/desktop');
    vi.stubEnv('PANTHEON_DATA_DIR', undefined);
    expect(resolveDesktopUserDataDirectory()).toBe(defaultDesktopUserDataDirectory());
  });

  it.runIf(process.platform === 'linux')(
    'prefers PANTHEON_DESKTOP_DATA_DIR over PANTHEON_DATA_DIR on Linux',
    () => {
      vi.stubEnv('PANTHEON_DATA_DIR', '/scenario/state');
      vi.stubEnv(
        'PANTHEON_DESKTOP_DATA_DIR',
        '/mnt/c/Users/someone/AppData/Roaming/Pantheon Desktop',
      );
      expect(resolveDesktopUserDataDirectory()).toBe(
        '/mnt/c/Users/someone/AppData/Roaming/Pantheon Desktop',
      );
    },
  );
});
