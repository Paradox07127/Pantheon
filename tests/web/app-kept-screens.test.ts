import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

const { seen, screen } = vi.hoisted(() => {
  const seen = {
    mounts: {} as Record<string, number>,
    /** The screen that throws while it renders. */
    broken: null as string | null,
    palette: [] as {
      open: boolean;
      items: { id: string }[];
      onOpenChange: (open: boolean) => void;
    }[],
    controls: null as { onSearch: () => void } | null,
  };
  // Each screen counts its mounts in a state initialiser, which runs once per mount.
  const screen = (name: string) => async () => {
    const { createElement, useState } = await import('react');
    return () => {
      if (seen.broken === name) throw new Error(`bad ${name} screen`);
      useState(() => (seen.mounts[name] = (seen.mounts[name] ?? 0) + 1));
      return createElement('div', { 'data-screen': name });
    };
  };
  return { seen, screen };
});
const { list, needs } = vi.hoisted(() => ({
  list: { data: [], loading: false, error: null, reload() {} },
  needs: { items: [], loading: false, error: null, reload() {} },
}));
vi.mock('@/screens/sessions/SessionsScreen', async () => ({
  SessionsScreen: await screen('sessions')(),
}));
vi.mock('@/screens/memory/MemoryScreen', async () => ({
  MemoryScreen: await screen('memory')(),
}));
vi.mock('@/screens/trace/TraceScreen', async () => ({ TraceScreen: await screen('trace')() }));
vi.mock('@/screens/project/ProjectScreen', async () => ({
  ProjectScreen: await screen('project')(),
}));
vi.mock('@/screens/projects/ProjectsScreen', async () => ({
  ProjectsScreen: await screen('projects')(),
}));
vi.mock('@/screens/settings/ProjectSettingsScreen', async () => ({
  ProjectSettingsScreen: await screen('settings')(),
  SettingsTools: () => null,
}));
vi.mock('@/components/Sidebar', async () => {
  const { createElement } = await import('react');
  return {
    Sidebar: () => createElement('nav', { 'data-sidebar': '' }),
    useSidebarLayout: () => ({ collapsed: false, toggle() {} }),
  };
});
vi.mock('@/components/TopBar', () => ({ TopBar: () => null }));
vi.mock('@/components/Shortcuts', () => ({ ShortcutSheet: () => null }));
vi.mock('@/components/Toast', () => ({ Toasts: () => null, toast: vi.fn() }));
vi.mock('@/components/WindowControls', () => ({
  WindowControls: (props: { onSearch: () => void }) => {
    seen.controls = props;
    return null;
  },
}));
vi.mock('@/components/CommandPalette', () => ({
  CommandPalette: (props: (typeof seen.palette)[number]) => {
    seen.palette.push(props);
    return null;
  },
}));
vi.mock('@/screens/sessions/model', async (actual) => {
  const real = await actual<typeof import('@/screens/sessions/model')>();
  return { ...real, groupWorkbenchSessions: vi.fn(real.groupWorkbenchSessions) };
});
vi.mock('@/data/workbench-sessions', async (actual) => ({
  ...(await actual<object>()),
  useSessionList: () => list,
}));
vi.mock('@/data/needs-you', async (actual) => ({
  ...(await actual<object>()),
  useNeedsYou: () => needs,
}));
vi.mock('@/data/notifications', async (actual) => ({
  ...(await actual<object>()),
  useNotices: () => {},
}));
vi.mock('@/screens/sessions/parts', () => ({ useQueueDispatch: () => {} }));
vi.mock('@/data/facts-read', () => ({ useFactsRefreshOnOpen: () => {} }));
vi.mock('@/components/NoticeFeed', () => ({ NoticeFeed: () => null }));

import { act, createElement } from 'react';
import { App } from '@/App';
import { useBoard } from '@/data/board';
import { useCurrentProject } from '@/data/current-project';
import { useShell } from '@/store';
import { FakeDocument, FakeElement, type FakeNode } from './web-fake-dom.js';
import './i18n-setup.js';

const doc = new FakeDocument();
const win = {
  document: doc,
  HTMLIFrameElement: class {},
  innerWidth: 1440,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  addEventListener() {},
  removeEventListener() {},
};
doc.defaultView = win;
const container = doc.createElement('div');
doc.body.appendChild(container);
let root: { render: (node: ReactNode) => void; unmount: () => void };

const project = (id: string) => ({ id, name: id, roots: [] });
const shown = (name: string) =>
  find(container, (n) => n instanceof FakeElement && n.getAttribute('data-screen') === name);
function find(node: FakeNode, test: (n: FakeNode) => boolean): FakeElement | undefined {
  if (test(node)) return node as FakeElement;
  for (const c of node.childNodes) {
    const hit = find(c, test);
    if (hit) return hit;
  }
}
// Animation frame callbacks wait here until `frame()` runs the ones asked for so far.
let frames: (() => void)[] = [];
const go = (screen: Parameters<ReturnType<typeof useShell.getState>['setScreen']>[0]) =>
  act(() => useShell.getState().setScreen(screen));

beforeAll(async () => {
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'MutationObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => frames.push(run));
  vi.stubGlobal('cancelAnimationFrame', (id: number) => delete frames[id - 1]);
  useBoard.setState({
    start() {},
    stop() {},
    board: { projects: [project('alpha'), project('beta')] } as never,
  });
  useCurrentProject.getState().choose('alpha');
  useShell.setState({ screen: 'sessions' });
  const { createRoot } = await import('react-dom/client');
  root = createRoot(container as never);
  await act(() => root.render(createElement(App)));
});

afterAll(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it('keeps a visited screen mounted and hidden while another screen shows', async () => {
  expect(shown('sessions')?.style.display).not.toBe('none');
  await go('trace');
  expect(shown('trace')?.style.display).not.toBe('none');
  // display:none takes the screen out of the accessibility tree.
  expect(shown('sessions')?.style.display).toBe('none');
  await go('sessions');
  expect(shown('sessions')?.style.display).toBe('');
  expect(shown('trace')?.style.display).toBe('none');
  expect(seen.mounts).toMatchObject({ sessions: 1, trace: 1 });
});

const sidebar = () =>
  find(container, (n) => n instanceof FakeElement && n.hasAttribute('data-sidebar'));
const alert = () =>
  find(container, (n) => n instanceof FakeElement && n.getAttribute('role') === 'alert');
const press = (button: FakeElement) => {
  const key = Object.keys(button).find((k) => k.startsWith('__reactProps'))!;
  return act(() => (button as never as Record<string, { onClick: () => void }>)[key]!.onClick());
};

it('puts a failure line in place of a screen that throws, keeps the sidebar, and mounts the screen again on retry', async () => {
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
  seen.broken = 'memory';
  const mounts = seen.mounts.memory ?? 0;
  await go('memory');
  expect(shown('memory')).toBeUndefined();
  expect(sidebar()).toBeDefined();
  expect(alert()?.textContent).toContain('bad memory screen');
  seen.broken = null;
  await press(find(alert()!, (n) => n.nodeName === 'BUTTON')!);
  expect(alert()).toBeUndefined();
  expect(shown('memory')).toBeDefined();
  expect(seen.mounts.memory).toBe(mounts + 1);
  quiet.mockRestore();
});
