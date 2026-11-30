import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let storage: typeof import('@/data/local-storage');
beforeEach(async () => {
  vi.stubGlobal('localStorage', {
    getItem: () => {
      throw new Error('storage disabled');
    },
    setItem: () => {
      throw new Error('quota exceeded');
    },
    removeItem: () => {},
  });
  vi.resetModules();
  storage = await import('@/data/local-storage');
});
afterEach(() => vi.unstubAllGlobals());

describe('local storage that fails', () => {
  it('reports a failed write once per window', () => {
    const report = vi.fn();
    storage.onStorageFailure(report);
    expect(storage.writeStorage('pantheon.test.v1', 'on')).toBe(false);
    expect(storage.writeStorage('pantheon.test.v1', 'off')).toBe(false);
    expect(report.mock.calls).toEqual([[]]);
  });

  it('reports a failure that came before anyone listened', () => {
    expect(storage.readStorage('pantheon.test.v1')).toBeNull();
    const report = vi.fn();
    storage.onStorageFailure(report);
    expect(report.mock.calls).toEqual([[]]);
  });

  it('reports nothing while storage works', () => {
    vi.stubGlobal('localStorage', { setItem: () => {}, removeItem: () => {} });
    const report = vi.fn();
    storage.onStorageFailure(report);
    expect(storage.writeStorage('pantheon.test.v1', 'on')).toBe(true);
    expect(storage.writeStorage('pantheon.test.v1', null)).toBe(true);
    expect(report).not.toHaveBeenCalled();
  });

  it.each([
    ['restoring the query cache', async () => void (await import('@/data/query-cache'))],
    ['starting the language', async () => (await import('@/i18n')).startLocale()],
    ['choosing the language', async () => void (await import('@/i18n')).chooseLocale('zh-CN')],
  ])('reports a failure in %s instead of throwing', async (_name, run) => {
    vi.stubGlobal('window', {});
    vi.stubGlobal('navigator', { languages: ['zh-CN'] });
    vi.stubGlobal('document', { documentElement: {} });
    vi.stubGlobal('location', { reload: () => {} });
    const report = vi.fn();
    storage.onStorageFailure(report);
    await run();
    expect(report).toHaveBeenCalledTimes(1);
  });
});
