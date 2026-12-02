import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
import { find } from './web-hook-host.js';
import { SettingsNav } from '@/screens/settings/SettingsNav';
import { useSettingsView } from '@/screens/settings/view';

const field = () => find(SettingsNav({ page: 'appearance' }), (n) => n.props.type === 'search');

afterEach(() => {
  vi.unstubAllGlobals();
  useSettingsView.setState({ page: 'general', query: '' });
});

describe('settings navigation while searching', () => {
  it('moves through the results with the arrow keys and opens one with Enter', () => {
    vi.stubGlobal('requestAnimationFrame', () => 0);
    useSettingsView.setState({ page: 'general', query: '字号' });
    const key = (name: string) =>
      field().props.onKeyDown({ key: name, preventDefault() {}, stopPropagation() {} });
    key('ArrowDown');
    key('ArrowDown');
    expect(field().props['aria-activedescendant']).toBe('settings-hit-1');
    key('ArrowUp');
    key('ArrowDown');
    key('Enter');
    expect(useSettingsView.getState()).toMatchObject({ page: 'appearance', query: '' });
  });
});
