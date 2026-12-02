import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ReactNode } from 'react';
import { find, mount as host, named, nodes, unmountAll } from './web-hook-host.js';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
import { DEFAULT_DIFF_PREFS, getDiffPrefs, readDiffPrefs, setDiffPrefs } from '@/data/diff-prefs';
import {
  applyLook,
  DEFAULT_LAYOUT,
  DEFAULT_LOOK,
  getLook,
  readLook,
  setLayout,
  setLook,
} from '@/data/layout';
import {
  DEFAULT_NOTIFICATIONS,
  getNotificationPrefs,
  setNotificationPrefs,
} from '@/data/notifications';
import { DEFAULT_SESSION_DISPLAY, setSessionDisplay } from '@/data/session-display';
import { DiffPage } from '@/screens/settings/DiffPage';
import { ProjectSettingsScreen } from '@/screens/settings/ProjectSettingsScreen';
import { useSettingsView, type SettingsPage } from '@/screens/settings/view';
import { setLocaleSync } from '@/i18n';
import { zh, zhCatalog } from './i18n-setup.js';

const settingsCss = readFileSync(
  fileURLToPath(new URL('../../apps/web/src/screens/settings/settings.css', import.meta.url)),
  'utf8',
);

let stored: Map<string, string>;
let systemReduces = false;
const LANGUAGE = zh('settings.appearance.language');
const SLEEP = zh('settings.keepAwake.toggle');
async function mount<T>(body: () => T) {
  const h = host(body);
  await h.flush();
  return h;
}
const child = (node: { type: unknown; props: unknown }) =>
  mount(() => (node.type as (props: unknown) => unknown)(node.props));
const labelled = (tree: unknown, label: string) =>
  find(tree as never, (n) => n.props['aria-label'] === label);
const rowLabels = (tree: unknown) =>
  nodes(tree as never)
    .filter((n) => typeof n.type === 'function' && n.type.name === 'Row')
    .map((n) => n.props.label);

const properties = () => {
  const set = new Map<string, string>();
  return {
    set,
    setProperty: (name: string, value: string) => void set.set(name, value),
    removeProperty: (name: string) => set.delete(name),
  };
};

async function appPage(page: SettingsPage, name: string) {
  useSettingsView.setState({ page });
  const screen = await mount(() => ProjectSettingsScreen());
  const app = await child(named(screen.value, 'AppPage'));
  return child(named(app.value as ReactNode, name));
}

beforeEach(() => {
  stored = new Map();
  systemReduces = false;
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  });
  vi.stubGlobal('window', {
    innerWidth: 1440,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: systemReduces }),
  });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
  setDiffPrefs(DEFAULT_DIFF_PREFS);
  setLook(DEFAULT_LOOK);
  setLayout(DEFAULT_LAYOUT);
  setNotificationPrefs(DEFAULT_NOTIFICATIONS);
  setSessionDisplay(DEFAULT_SESSION_DISPLAY);
  useSettingsView.setState({ page: 'general', query: '' });
  setLocaleSync('zh-CN', zhCatalog());
});

describe('the general page', () => {
  it('holds the language and the sleep switch', async () => {
    const general = await appPage('general', 'GeneralPage');
    expect(rowLabels(general.value)).toEqual([LANGUAGE, SLEEP]);
    expect(labelled(general.value, LANGUAGE)).toBeDefined();
    const sleep = labelled(general.value, SLEEP);
    sleep.props.onChange({ target: { checked: false } });
    expect(getNotificationPrefs().keep_awake).toBe(false);
  });
});

describe('the code font', () => {
  it('sets the bundled monospace font until the system one is chosen', async () => {
    expect(readLook(null).code_family).toBe('bundled');
    const body = { dataset: {} as Record<string, string | undefined>, style: properties() };
    applyLook(getLook(), body, false);
    expect(body.dataset.codeFamily).toBe('bundled');
    const page = await appPage('appearance', 'AppearancePage');
    labelled(page.value, zh('settings.appearance.codeFamily')).props.onValueChange('system');
    expect(getLook().code_family).toBe('system');
    applyLook(getLook(), body, false);
    expect(body.dataset.codeFamily).toBe('system');
    const rule = /\.pt\[data-code-family='system'\]\s*\{([^}]*)\}/.exec(settingsCss)?.[1] ?? '';
    const stack = /--font-mono:\s*([^;]*);/.exec(rule)?.[1] ?? '';
    expect(stack.split(',')[0]!.trim()).toBe('ui-monospace');
    expect(stack).not.toContain('Geist');
  });
});

describe('reduced motion', () => {
  it('reads the old switch values as following the system and reduced', () => {
    expect(readLook(JSON.stringify({ motion: 'standard' })).motion).toBe('system');
    expect(readLook(JSON.stringify({ motion: 'reduced' })).motion).toBe('reduced');
  });
});

describe('the diff page', () => {
  it('stores the default view and the tab width', async () => {
    expect(readDiffPrefs(null)).toMatchObject({ view: 'unified', tab_size: 4 });
    const page = await mount(() => DiffPage());
    labelled(page.value, zh('settings.diff.view')).props.onValueChange('split');
    labelled(page.value, zh('settings.diff.tabSize')).props.onValueChange(8);
    expect(getDiffPrefs()).toMatchObject({ view: 'split', tab_size: 8 });
  });
});
