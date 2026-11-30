import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const NOTICE = '本窗口无法写入本机存储，这里的改动只保留到窗口关闭。';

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
    expect(report.mock.calls).toEqual([[NOTICE]]);
  });

  it('reports a failure that came before anyone listened', () => {
    expect(storage.readStorage('pantheon.test.v1')).toBeNull();
    const report = vi.fn();
    storage.onStorageFailure(report);
    expect(report.mock.calls).toEqual([[NOTICE]]);
  });

  it('reports nothing while storage works', () => {
    vi.stubGlobal('localStorage', { setItem: () => {}, removeItem: () => {} });
    const report = vi.fn();
    storage.onStorageFailure(report);
    expect(storage.writeStorage('pantheon.test.v1', 'on')).toBe(true);
    expect(storage.writeStorage('pantheon.test.v1', null)).toBe(true);
    expect(report).not.toHaveBeenCalled();
  });
});
