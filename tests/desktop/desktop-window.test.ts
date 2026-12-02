import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MenuItemConstructorOptions } from 'electron';
import {
  appMenuTemplate,
  readWindowState,
  writeWindowState,
} from '../../apps/desktop/src/main/window.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.useRealTimers();
});
function tempFile(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-window-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return path.join(root, 'nested/window.json');
}

describe('window state file', () => {
  it('reads back what it wrote', () => {
    const file = tempFile();
    const state = { x: 120, y: 64, width: 1400, height: 900, maximized: true };
    writeWindowState(file, state);
    expect(readWindowState(file)).toEqual(state);
  });
});

describe('application menu', () => {
  const items = (template: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] =>
    template.flatMap((menu) => [
      menu,
      ...items((menu.submenu ?? []) as MenuItemConstructorOptions[]),
    ]);
  const menu = (platform: NodeJS.Platform = 'darwin', dev = false) => {
    const send = vi.fn();
    const about = vi.fn();
    return {
      send,
      about,
      template: appMenuTemplate({
        platform,
        name: 'Pantheon',
        dev,
        send,
        zoom: vi.fn(),
        newWindow: vi.fn(),
        openLogs: vi.fn(),
        about,
        mini: { shown: false, toggle: vi.fn() },
      }),
    };
  };

  it.each(['darwin', 'win32', 'linux'] as const)(
    'has the app, file, edit, view, window and Help menus on %s',
    (platform) => {
      expect(menu(platform).template.map((m) => m.label)).toEqual([
        ...(platform === 'darwin' ? ['Pantheon'] : []),
        '文件',
        '编辑',
        '视图',
        '窗口',
        '帮助',
      ]);
    },
  );
});
