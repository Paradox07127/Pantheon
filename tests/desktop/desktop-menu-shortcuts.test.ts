import { describe, expect, it, vi } from 'vitest';
import type { MenuItemConstructorOptions } from 'electron';
import { appMenuTemplate, readMenuShortcuts } from '../../apps/desktop/src/main/window.js';

const items = (template: MenuItemConstructorOptions[]) =>
  template.flatMap((menu) => (menu.submenu ?? []) as MenuItemConstructorOptions[]);

describe('menu keys the renderer sends', () => {
  it('builds the menu with the keys sent and the defaults for the rest', () => {
    const template = appMenuTemplate({
      platform: 'darwin',
      name: 'Pantheon',
      dev: false,
      send: vi.fn(),
      zoom: vi.fn(),
      newWindow: vi.fn(),
      openLogs: vi.fn(),
      about: vi.fn(),
      mini: { shown: false, toggle: vi.fn() },
      accelerators: readMenuShortcuts({ 'new-session': 'Meta+Shift+N' })!,
    });
    const accelerator = (label: string) =>
      items(template).find((i) => i.label === label)!.accelerator;
    expect(accelerator('新会话')).toBe('CmdOrCtrl+Shift+N');
    expect(accelerator('打开项目…')).toBe('CmdOrCtrl+O');
    expect(accelerator('设置…')).toBe('CmdOrCtrl+,');
  });
});
