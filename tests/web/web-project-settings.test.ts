import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BridgeResult } from '@pantheon/protocol';
import { useBoard } from '@/data/board';
import {
  changeLine,
  inventoryState,
  loadState,
  readInventory,
  savedOverrides,
  selectionChanges,
  setClosed,
  setOpened,
  type ExtensionInventory,
  type ExtensionOverrides,
} from '@/data/extensions';
import { ProjectSettingsScreen } from '@/screens/settings/ProjectSettingsScreen';
import { useSettingsView } from '@/screens/settings/view';
import { zh } from './i18n-setup.js';

const TRACING = 'tracing@codex-observability-plugin';

const inventory: ExtensionInventory = {
  runtime: 'codex',
  mcp_servers: [
    { name: 'code-search', enabled: true },
    { name: 'docs', enabled: false, plugin: 'docs@local-market' },
  ],
  plugins: [
    { id: TRACING, enabled: true },
    { id: 'docs@local-market', enabled: false },
  ],
  skills: [
    {
      id: '/Users/me/.codex/skills/review/SKILL.md',
      name: 'review',
      path: '/Users/me/.codex/skills/review/SKILL.md',
      enabled: true,
    },
    {
      id: '/Users/me/.codex/plugins/docs/skills/write-docs/SKILL.md',
      name: 'write-docs',
      enabled: false,
      path: '/Users/me/.codex/plugins/docs/skills/write-docs/SKILL.md',
      plugin: 'docs@local-market',
    },
  ],
  apps: true,
  connectors: [
    { name: 'calendar', title: 'Calendar', enabled: true },
    { name: 'drive', title: 'Drive', enabled: false },
  ],
  hooks: [{ event: 'SessionStart', plugin: TRACING }, { event: 'Stop' }],
};

const saved: ExtensionOverrides = {
  disabled_mcp_servers: ['code-search', 'removed-server'],
  disabled_plugins: ['gone@old-market'],
  disabled_skills: [
    '/Users/me/.codex/skills/review/SKILL.md',
    '/Users/me/.codex/skills/old/SKILL.md',
  ],
  disable_apps: true,
  disable_hooks: false,
};

const REVIEW = '/Users/me/.codex/skills/review/SKILL.md';
const NONE = savedOverrides({}, 'codex');
const loadedOf = (items: readonly { loaded: boolean }[]) => items.map((i) => i.loaded);

describe('settings groups', () => {
  const project = { id: 'alpha', revision: 1, name: 'Alpha app', roots: ['/work/alpha'] };
  const groupLabels = (html: string) =>
    [...html.matchAll(/role="group" aria-label="([^"]+)"/g)].map((m) => m[1]);

  beforeEach(() => vi.stubGlobal('window', {}));
  afterEach(() => {
    vi.unstubAllGlobals();
    useBoard.setState({ board: null });
    useSettingsView.setState({ page: 'general', detail: null });
  });
  const render = () => renderToStaticMarkup(createElement(ProjectSettingsScreen));

  it.each([
    ['with a project', [project]],
    ['without a project', []],
  ])('shows the same five groups %s', (_name, projects) => {
    useBoard.setState({ board: { cursor: 0, projects, sessions: [] } as never });
    expect(groupLabels(render())).toEqual(
      ['general', 'models', 'project', 'connections', 'data'].map((g) => zh(`settings.nav.${g}`)),
    );
  });
});

describe('initial state', () => {
  it('drops the retired connector switch from a saved row', () => {
    const old = { ...NONE, enabled_user_apps: true } as ExtensionOverrides;
    expect(savedOverrides({ extension_overrides: { codex: old } }, 'codex')).toEqual(NONE);
  });

  it("takes the project's closing list off the machine setup", () => {
    expect(savedOverrides({ extension_overrides: { codex: saved } }, 'codex')).toBe(saved);
    const state = loadState(inventory, saved);
    expect(loadedOf(state.mcp_servers)).toEqual([false, false]);
    expect(loadedOf(state.plugins)).toEqual([true, false]);
    expect(loadedOf(state.skills)).toEqual([false, false]);
    expect(loadedOf(state.connectors)).toEqual([false, false]);
    expect(state.hooks.loaded).toBe(true);
  });
});

describe('changes before saving', () => {
  const off = zh('data.extensions.turnOff');
  const on = zh('data.extensions.restore');

  it('lists each closing and restoring against the saved list', () => {
    const after = setOpened(
      setClosed(
        setClosed(saved, 'disabled_plugins', TRACING, true),
        'disabled_skills',
        REVIEW,
        false,
      ),
      'enabled_user_connectors',
      'calendar',
      true,
    );
    const changes = selectionChanges(saved, after);
    expect(changes).toEqual([
      { field: 'disabled_plugins', entry: TRACING, closed: true },
      { field: 'disabled_skills', entry: REVIEW, closed: false },
      { field: 'enabled_user_connectors', entry: 'calendar', closed: false },
      { field: 'disable_apps', entry: null, closed: false },
    ]);
    expect(changes.map((c) => changeLine(c, inventory, 'codex'))).toEqual([
      { action: off, what: `${zh('data.extensions.plugin')} ${TRACING}` },
      { action: on, what: `${zh('data.extensions.skill')} review` },
      { action: on, what: 'Apps Calendar' },
      { action: on, what: 'Apps' },
    ]);
  });
});

describe('inventory tab', () => {
  const bridge = (result: BridgeResult<unknown>) => ({ query: async () => result });

  it('reads the inventory with the project and runtime', async () => {
    let asked: unknown;
    const result = await readInventory(
      {
        query: async (method, params) => {
          asked = { method, params };
          return { ok: true, value: inventory };
        },
      },
      'project',
      'codex',
    );
    expect(asked).toEqual({
      method: 'extensions.inventory',
      params: { project_id: 'project', runtime: 'codex' },
    });
    expect(inventoryState(result)).toEqual({ state: 'ready', inventory });
  });

  it('refuses an incomplete result and a missing bridge', async () => {
    const bad = await readInventory(
      bridge({ ok: true, value: { runtime: 'codex' } }),
      'p',
      'codex',
    );
    expect(!bad.ok && bad.error.code).toBe('bad_response');
    const { connectors: _, ...unlisted } = inventory;
    const partial = await readInventory(bridge({ ok: true, value: unlisted }), 'p', 'codex');
    expect(!partial.ok && partial.error.code).toBe('bad_response');
    const none = await readInventory(undefined, 'p', 'codex');
    expect(!none.ok && none.error.code).toBe('bridge_unavailable');
  });
});
