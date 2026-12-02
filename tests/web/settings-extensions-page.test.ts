import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
import type { ExtensionInventory } from '@/data/extensions';

const inventory: ExtensionInventory = {
  runtime: 'claude',
  mcp_servers: [
    { name: 'postgres', enabled: true },
    { name: 'sentry', enabled: false },
  ],
  plugins: [{ id: 'tools@market', enabled: true }],
  skills: [{ id: '/s/SKILL.md', name: 'review', path: '/s/SKILL.md', enabled: true }],
  apps: true,
  connectors: [{ name: 'drive', title: 'Drive', enabled: true }],
  hooks: [{ event: 'PreToolUse' }, { event: 'Stop', plugin: 'tools@market' }],
};

// The reads answer at once, so a string render shows the page with its inventory.
const reads = vi.hoisted(() => ({ calls: [] as unknown[][], loading: false, unsupported: false }));
const RAW = 'Runtime does not support extension inventory';
vi.mock('@/data/extensions', async (actual) => {
  const real = await actual<typeof import('@/data/extensions')>();
  return {
    ...real,
    useInventories: (...args: unknown[]) => {
      reads.calls.push(args);
      return {
        states: reads.loading
          ? {}
          : reads.unsupported
            ? Object.fromEntries(
                real.RUNTIMES.map((r) => [
                  r,
                  real.inventoryState({
                    ok: false,
                    error: { code: 'unsupported_capability', message: RAW },
                  }),
                ]),
              )
            : Object.fromEntries(
                real.RUNTIMES.map((r) => [
                  r,
                  { state: 'ready', inventory: { ...inventory, runtime: r } },
                ]),
              ),
        reload() {},
      };
    },
  };
});

import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useBoard } from '@/data/board';
import { ProjectSettingsScreen } from '@/screens/settings/ProjectSettingsScreen';
import { pageHeader } from '@/screens/settings/settings-header';
import { useSettingsView } from '@/screens/settings/view';
import { setLocaleSync } from '@/i18n';
import { zh, zhCatalog } from './i18n-setup.js';

const project = {
  id: 'alpha',
  revision: 3,
  name: 'Alpha app',
  roots: ['/work/alpha'],
  extension_overrides: {
    claude: {
      disabled_mcp_servers: [],
      disabled_plugins: ['old-lint@market'],
      disabled_skills: [],
      disable_apps: false,
      disable_hooks: false,
    },
  },
};

const IMPACT = zh('settings.extensions.impact');
const render = () => renderToStaticMarkup(createElement(ProjectSettingsScreen));
const body = (html: string) => html.slice(html.indexOf('class="ps-pane"'));
const section = (html: string, title: string) => {
  const start = html.indexOf(`<section class="ps-sec" aria-label="${title}">`);
  return start < 0 ? '' : html.slice(start, html.indexOf('</section>', start));
};

beforeEach(() => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
  useBoard.setState({
    board: { cursor: 1, projects: [project], sessions: [] },
    status: { state: 'live' },
  } as never);
  useSettingsView.setState({ page: 'extensions', detail: 'alpha', runtime: 'claude' });
  reads.calls = [];
  reads.loading = false;
  reads.unsupported = false;
});
afterEach(() => {
  setLocaleSync('zh-CN', zhCatalog());
  vi.unstubAllGlobals();
  useBoard.setState({ board: null });
  useSettingsView.setState({ page: 'general', detail: null });
});

describe('extensions page header', () => {
  it('reads the inventory again when the header refresh is pressed', () => {
    render();
    const before = reads.calls.at(-1);
    const Tools = pageHeader('projects').tools as () => ReactElement<{ onClick: () => void }>;
    const button = Tools();
    button.props.onClick();
    render();
    expect(reads.calls.at(-1)).toEqual(['alpha', (before![1] as number) + 1]);
  });
});

describe('extensions runtime tabs', () => {
  it('shows one tab per runtime with its mark and name, the open one selected', () => {
    const html = body(render());
    const runtime = zh('settings.common.runtime');
    expect(html).toMatch(
      new RegExp(
        `role="tablist"[^>]*aria-label="${runtime}"|aria-label="${runtime}"[^>]*role="tablist"`,
      ),
    );
    const tabs = [...html.matchAll(/<button[^>]*role="tab"[^>]*>(.*?)<\/button>/g)];
    expect(tabs.map((m) => m[1]!.replace(/<svg.*?<\/svg>/g, '<mark>'))).toEqual([
      '<mark>Claude',
      '<mark>Codex',
      '<mark>agy',
      '<mark>grok',
    ]);
    expect(tabs[0]![0]).toContain('aria-selected="true"');
    expect(tabs[1]![0]).toContain('aria-selected="false"');
    expect(html).not.toContain('rev 3');
  });
});

describe('extensions save bar', () => {
  it('pins the effect of saving under the list, with the runtime name and the save button', () => {
    const html = body(render());
    const list = html.indexOf('class="ps-col"');
    const bar = html.indexOf(`<div class="ex-ft" role="group" aria-label="${IMPACT}">`);
    expect(bar).toBeGreaterThan(list);
    // The bar is not one of the list's sections.
    expect(section(html, IMPACT)).toBe('');
    const footer = html.slice(bar);
    expect(footer).toContain('<span class="mu">Claude</span>');
    expect(footer).not.toContain('rev 3');
    expect(footer).toContain(zh('settings.common.noChanges'));
    expect(footer).toContain(
      `<button type="button" class="btn pri" disabled="" aria-disabled="true">${zh('settings.common.save')}</button>`,
    );
  });
});
