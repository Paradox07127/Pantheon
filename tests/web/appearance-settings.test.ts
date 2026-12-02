import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, named, nodes, unmountAll } from './web-hook-host.js';
import { zh } from './i18n-setup.js';
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector({ board: null }), {
    getState: () => ({ board: null }),
    subscribe: () => () => {},
  }),
}));
vi.mock('@/store', () => ({
  useShell: (selector: any) => selector({ theme: 'system', setTheme() {} }),
}));
vi.mock('@/screens/settings/view', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSettingsView: (select: any) =>
    select({ runtime: 'codex', setRuntime() {}, page: 'appearance', setPage() {} }),
}));
import { DEFAULT_APPEARANCE, DEFAULT_LOOK, getLook, setAppearance, setLook } from '@/data/layout';
import { ProjectSettingsScreen } from '@/screens/settings/ProjectSettingsScreen';

let stored: Map<string, string>;
const appearance = (key: string) => zh(`settings.appearance.${key}`);
const child = (node: any) => mount(() => node.type(node.props));

beforeEach(() => {
  stored = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  });
  vi.stubGlobal('window', {
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false }),
    pantheon: { zoomFactor: vi.fn(async () => ({ ok: true, value: 1 })) },
  });
});
afterEach(() => {
  unmountAll();
  setLook(DEFAULT_LOOK);
  setAppearance(DEFAULT_APPEARANCE);
  vi.unstubAllGlobals();
});
describe('the Appearance page', () => {
  async function page() {
    const screen = mount(() => ProjectSettingsScreen());
    const app = child(named(screen.value, 'AppPage'));
    const h = child(named(app.value, 'AppearancePage'));
    await h.flush();
    return h;
  }

  it('changes the palette, code font, interface font and motion from their controls', async () => {
    const h = await page();
    const control = (key: string) =>
      nodes(h.value).find((n) => n.props['aria-label'] === appearance(key))!;
    control('colorblind').props.onChange({ target: { checked: true } });
    control('codeFamily').props.onValueChange('system');
    control('uiFamily').props.onValueChange('mono');
    control('reduceMotion').props.onValueChange('reduced');
    control('sendKey').props.onValueChange('meta-enter');
    expect(getLook()).toEqual({
      ...DEFAULT_LOOK,
      colorblind: true,
      code_family: 'system',
      ui_family: 'mono',
      motion: 'reduced',
      send_key: 'meta-enter',
    });
  });
});
