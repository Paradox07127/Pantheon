import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MenuItemConstructorOptions } from 'electron';
import { setMenuLocale } from '../../apps/desktop/src/main/locales.js';
import { readLocale } from '../../apps/desktop/src/main/settings.js';
import { appMenuTemplate } from '../../apps/desktop/src/main/window.js';

afterEach(() => setMenuLocale('zh-CN'));

const labels = (platform: NodeJS.Platform) =>
  appMenuTemplate({
    platform,
    name: 'Pantheon',
    dev: true,
    send: vi.fn(),
    zoom: vi.fn(),
    newWindow: vi.fn(),
    openLogs: vi.fn(),
    about: vi.fn(),
    mini: { shown: false, toggle: vi.fn() },
  }).flatMap((menu) => [
    menu.label,
    ...((menu.submenu ?? []) as MenuItemConstructorOptions[]).flatMap((i) => i.label ?? []),
  ]);

describe('menu language', () => {
  it('builds the application menu in Simplified Chinese', () => {
    setMenuLocale('zh-CN');
    expect(labels('darwin')).toEqual([
      'Pantheon',
      '关于 Pantheon',
      '设置…',
      '服务',
      '隐藏 Pantheon',
      '隐藏其他',
      '全部显示',
      '退出 Pantheon',
      '文件',
      '新会话',
      '打开项目…',
      '打开最近使用',
      '新窗口',
      '关闭窗口',
      '编辑',
      '撤销',
      '重做',
      '剪切',
      '拷贝',
      '粘贴',
      '粘贴并匹配样式',
      '删除',
      '全选',
      '查找…',
      '语音',
      '视图',
      '显示/隐藏侧栏',
      '显示详情',
      '显示概览',
      '后退',
      '前进',
      '实际大小',
      '放大',
      '缩小',
      '进入全屏幕',
      '重新载入',
      '切换开发者工具',
      '窗口',
      '最小化',
      '缩放',
      '迷你窗',
      '前置全部窗口',
      '帮助',
      '键盘快捷键',
      '打开日志文件夹',
      '复制诊断信息',
    ]);
    expect(labels('win32')).toContain('退出');
    expect(labels('win32').at(-1)).toBe('关于 Pantheon');
  });

  it('reads a saved language choice, else the system choice', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-locale-'));
    try {
      const file = path.join(root, 'settings.json');
      expect(readLocale(file)).toBe('system');
      writeFileSync(file, JSON.stringify({ editor: 'cursor', locale: 'zh-CN' }));
      expect(readLocale(file)).toBe('zh-CN');
      writeFileSync(file, JSON.stringify({ locale: 'fr' }));
      expect(readLocale(file)).toBe('system');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
