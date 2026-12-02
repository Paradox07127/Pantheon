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
});
