import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { unmountAll } from './web-hook-host.js';
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector({ board: null }), {
    getState: () => ({ board: null, refresh() {} }),
    subscribe: () => () => {},
  }),
}));
vi.mock('@/store', () => {
  const shell = {
    theme: 'system',
    setTheme(theme: string) {
      shell.theme = theme;
    },
  };
  return { useShell: Object.assign((selector: any) => selector(shell), { getState: () => shell }) };
});
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
import { DEFAULT_DIFF_PREFS, DIFF_PREFS_KEY, getDiffPrefs, setDiffPrefs } from '@/data/diff-prefs';
import {
  APPEARANCE_KEY,
  DEFAULT_APPEARANCE,
  DEFAULT_LAYOUT,
  DEFAULT_LOOK,
  LOOK_KEY,
  setAccent,
  setAppearance,
  setLayout,
  setLook,
} from '@/data/layout';
import {
  DEFAULT_NOTIFICATIONS,
  getNotificationPrefs,
  NOTIFICATIONS_KEY,
  setNotificationPrefs,
} from '@/data/notifications';
import {
  exportPersonalSettings,
  importPersonalSettings,
  personalSettings,
} from '@/data/personal-settings';
import { setShortcutOverrides, setShortcut, SHORTCUTS_KEY, shortcutKeys } from '@/lib/shortcuts';
import { hitGroups } from '@/screens/settings/settings-jump';
import { useSettingsView } from '@/screens/settings/view';
import { useShell } from '@/store';

let stored: Map<string, string>;

function resetStores() {
  setAppearance(DEFAULT_APPEARANCE);
  setLook(DEFAULT_LOOK);
  setNotificationPrefs(DEFAULT_NOTIFICATIONS);
  setDiffPrefs(DEFAULT_DIFF_PREFS);
  setShortcutOverrides({});
  setAccent('default');
  useShell.getState().setTheme('system');
  setLayout(DEFAULT_LAYOUT);
}

beforeEach(() => {
  stored = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  });
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('document', {
    getElementById: () => null,
    createElement: () => ({}),
    head: { append() {} },
  });
  useSettingsView.setState({ page: 'data', query: '' });
});
afterEach(() => {
  unmountAll();
  resetStores();
  vi.unstubAllGlobals();
});

describe('settings search', () => {
  it('finds the page of a control by the control name', () => {
    expect(hitGroups('色盲友好配色').map((g) => g.page)).toEqual(['appearance']);
    expect(hitGroups('Dock').map((g) => g.page)).toEqual(['notifications']);
    expect(hitGroups('折叠侧栏').map((g) => g.page)).toEqual(['appearance']);
    expect(hitGroups('落回门禁').map((g) => g.page)).toEqual(['gates']);
    expect(hitGroups('外观').map((g) => g.page)).toEqual(['appearance']);
    expect(hitGroups('按钮颜色').map((g) => g.page)).toEqual(['appearance']);
  });
});

describe('personal settings export and import', () => {
  const change = () => {
    setAppearance({ density: 'compact', reading_width: 960 });
    setLook({ colorblind: true, send_key: 'meta-enter' });
    setNotificationPrefs({ sound: false, badge: false });
    expect(setShortcut('palette', 'Meta+P')).toBeNull();
    setDiffPrefs({ wrap: false, collapse: true });
  };

  it('restores the same state from its own export', () => {
    change();
    const before = personalSettings();
    const file = exportPersonalSettings();
    expect(JSON.parse(file).version).toBe(1);
    resetStores();
    expect(personalSettings()).not.toEqual(before);

    expect(importPersonalSettings(file)).toBe(true);
    expect(personalSettings()).toEqual(before);
    expect(shortcutKeys('palette')).toBe('Meta+P');
    expect(JSON.parse(stored.get(APPEARANCE_KEY)!)).toEqual(before.appearance);
    expect(JSON.parse(stored.get(LOOK_KEY)!)).toEqual(before.look);
    expect(JSON.parse(stored.get(NOTIFICATIONS_KEY)!)).toEqual(before.notifications);
    expect(JSON.parse(stored.get(SHORTCUTS_KEY)!)).toEqual({ palette: 'Meta+P' });
    expect(JSON.parse(stored.get(DIFF_PREFS_KEY)!)).toEqual(before.diff);
  });

  it('reads a file without the newer fields and rejects one with an unknown accent', () => {
    change();
    const file = JSON.parse(exportPersonalSettings());
    for (const key of ['accent', 'theme', 'layout', 'locale']) delete file[key];
    expect(importPersonalSettings(JSON.stringify(file))).toBe(true);
    expect(importPersonalSettings(JSON.stringify({ ...file, accent: 'teal' }))).toBe(false);
  });

  it('writes nothing when one store in the file is invalid', () => {
    change();
    const file = JSON.parse(exportPersonalSettings());
    file.notifications.sound = 'loud';
    resetStores();
    stored.clear();
    const before = personalSettings();
    expect(importPersonalSettings(JSON.stringify(file))).toBe(false);
    expect(personalSettings()).toEqual(before);
    expect(getNotificationPrefs()).toEqual(DEFAULT_NOTIFICATIONS);
    expect(getDiffPrefs()).toEqual(DEFAULT_DIFF_PREFS);
    expect([...stored.keys()]).toEqual([]);
    expect(importPersonalSettings('{"version":2}')).toBe(false);
    expect(importPersonalSettings('not json')).toBe(false);
  });
});
