import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { unmountAll } from './web-hook-host.js';
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector({ board: null }), {
    getState: () => ({ board: null }),
    subscribe: () => () => {},
  }),
}));
vi.mock('@/store', () => {
  const shell = { theme: 'system', setTheme() {} };
  return { useShell: Object.assign((selector: any) => selector(shell), { getState: () => shell }) };
});
vi.mock('@/screens/settings/view', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSettingsView: (select: any) =>
    select({ runtime: 'codex', setRuntime() {}, page: 'sessionDisplay', setPage() {}, query: '' }),
}));
import { DEFAULT_LOOK, readLook, setLook } from '@/data/layout';
import {
  DEFAULT_SESSION_DISPLAY,
  getSessionDisplay,
  readSessionDisplay,
  SESSION_DISPLAY_KEY,
  setSessionDisplay,
} from '@/data/session-display';

let stored: Map<string, string>;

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
  });
});
afterEach(() => {
  unmountAll();
  setSessionDisplay(DEFAULT_SESSION_DISPLAY);
  setLook(DEFAULT_LOOK);
  vi.unstubAllGlobals();
});

describe('session display store', () => {
  it('reads back what it stored', () => {
    const chosen = {
      state_motion: 'waiting',
      timeline: 'off',
      overview: 'folded',
      plan_bar: false,
      running_send: 'steer',
      reasoning: false,
      vendor_marks: 'mono',
      context_usage: false,
    } as const;
    setSessionDisplay(chosen);
    expect(getSessionDisplay()).toEqual(chosen);
    expect(readSessionDisplay(stored.get(SESSION_DISPLAY_KEY)!)).toEqual(chosen);
  });

  it('keeps reading the older tool call choices and takes the new one', () => {
    expect(readLook(JSON.stringify({ transcript: 'expanded' })).transcript).toBe('expanded');
    expect(readLook(JSON.stringify({ transcript: 'folded' })).transcript).toBe('folded');
    expect(readLook(JSON.stringify({ transcript: 'open-failed' })).transcript).toBe('open-failed');
    expect(readLook(JSON.stringify({ transcript: 'all' })).transcript).toBe('folded');
  });
});
