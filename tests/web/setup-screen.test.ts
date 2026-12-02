import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeStatus } from '@pantheon/protocol';
import { find, mount, nodes, text, unmountAll } from './web-hook-host.js';

const mock = vi.hoisted(() => ({
  read: { state: 'loading' } as unknown,
  refresh: vi.fn(),
}));
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);
vi.mock('@/data/runtime-status', async (actual) => ({
  ...(await actual<object>()),
  useRuntimeStatus: () => ({
    read: mock.read,
    runtimes: [],
    unavailable: {},
    refresh: mock.refresh,
  }),
}));

import { SetupScreen, useShowsSetup } from '@/screens/setup/SetupScreen';
import { useProjectsView } from '@/screens/projects/view';
import { useShell } from '@/store';
import { t } from '@/i18n';
import { zh } from './i18n-setup.js';

const openProject = zh('projects.open.title');

const status = (runtime: string, extra: Partial<RuntimeStatus> = {}): RuntimeStatus => ({
  runtime,
  enabled: true,
  installed: true,
  version: '2.4.1',
  min_version: '1.0.0',
  version_ok: true,
  auth: { state: 'ok', plan: 'max' },
  checked_at: '2026-11-11T00:00:00.000Z',
  ...extra,
});
const missing = (runtime: string) =>
  status(runtime, { installed: false, version: null, auth: { state: 'unknown' } });

const stored = new Map<string, string>();
beforeEach(() => {
  stored.clear();
  mock.read = { state: 'loading' };
  mock.refresh.mockReset();
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

const panel = (tree: unknown) => find(tree as never, (n) => 'aria-busy' in n.props);
const button = (tree: unknown, label: string) =>
  find(tree as never, (n) => n.type === 'button' && text(n).startsWith(label));

// The screen with each runtime row drawn, since the host draws only the screen's own function.
const drawn = (tree: unknown): never =>
  [
    tree,
    ...nodes(tree as never)
      .filter((n) => typeof n.type === 'function' && n.type.name === 'RuntimeRow')
      .map((r) => (r.type as (props: unknown) => unknown)(r.props)),
  ] as never;

describe('when first-time setup shows', () => {
  it('shows only once the board is loaded with no project and setup was never finished', () => {
    expect(stored.get('pantheon.setup-done.v1')).toBeUndefined();
    expect(mount(() => useShowsSetup(false, 0)).value).toBe(false);
    expect(mount(() => useShowsSetup(true, 0)).value).toBe(true);
  });

  it('never shows to someone who already has a project, even after removing it', () => {
    expect(mount(() => useShowsSetup(true, 1)).value).toBe(false);
    expect(stored.get('pantheon.setup-done.v1')).toBe('true');
    expect(mount(() => useShowsSetup(true, 0)).value).toBe(false);
  });
});

describe('first-time setup checks', () => {
  it('shows a signed-in runtime with its plan and version, and a missing one with its install command', () => {
    mock.read = { state: 'ready', statuses: [status('claude'), missing('codex')] };
    const h = mount(() => SetupScreen());
    expect(panel(h.value).props['aria-busy']).toBe(false);
    const all = text(drawn(h.value));
    expect(all).toContain(zh('settings.runtimes.signedIn'));
    expect(all).toContain('max');
    expect(all).toContain('2.4.1');
    expect(all).toContain(
      t({ id: 'setup.notFound', defaultMessage: '{command} not found' }, { command: 'codex' }),
    );
    expect(all).toContain('npm install -g @openai/codex');
    expect(all).not.toContain('npm install -g @anthropic-ai/claude-code');
    const copyLabel = t(
      { id: 'setup.copyCommand', defaultMessage: 'Copy {command}' },
      { command: 'npm install -g @openai/codex' },
    );
    const copy = find(drawn(h.value), (n) => n.props['aria-label'] === copyLabel);
    expect(text(copy)).toBe(zh('setup.copy'));
    expect(button(h.value, openProject).props['aria-disabled']).toBeUndefined();
  });

  it('finishes setup and opens the project dialog over the screen shown', () => {
    mock.read = { state: 'ready', statuses: [status('claude'), missing('codex')] };
    useShell.setState({ screen: 'memory' });
    useProjectsView.setState({ opening: false });
    const h = mount(() => SetupScreen());
    button(h.value, openProject).props.onClick();
    expect(useShell.getState().screen).toBe('memory');
    expect(useProjectsView.getState().opening).toBe(true);
  });
});
