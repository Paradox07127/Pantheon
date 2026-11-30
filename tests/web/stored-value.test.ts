import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { storedValue } from '@/data/stored-value';
import { onStorageFailure } from '@/data/local-storage';

const KEY = 'pantheon.test-stored.v1';

interface Shape {
  on: boolean;
}

const read = (raw: string | null): Shape => {
  const value = JSON.parse(raw ?? 'null') as { on?: unknown } | null;
  return { on: value?.on === true };
};

let stored: Map<string, string>;
let storageListeners: ((e: { key: string | null; newValue: string | null }) => void)[];

beforeEach(() => {
  stored = new Map();
  storageListeners = [];
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  });
  vi.stubGlobal('window', {
    addEventListener: (_type: string, listener: (typeof storageListeners)[number]) =>
      void storageListeners.push(listener),
    removeEventListener: (_type: string, listener: (typeof storageListeners)[number]) => {
      storageListeners = storageListeners.filter((l) => l !== listener);
    },
  });
});

afterEach(() => vi.unstubAllGlobals());

describe('a value kept in localStorage', () => {
  it('starts from the fallback when the stored text is not JSON', () => {
    stored.set(KEY, '{not json');
    const value = storedValue({ key: KEY, read, fallback: { on: false } });
    expect(value.get()).toEqual({ on: false });
  });

  it('tells its listeners the new value and stores it as JSON', () => {
    const value = storedValue({ key: KEY, read, fallback: { on: false } });
    const heard: Shape[] = [];
    value.subscribe(() => heard.push(value.get()));
    value.set({ on: true });
    expect(heard).toEqual([{ on: true }]);
    expect(stored.get(KEY)).toBe('{"on":true}');
  });

  it('follows another window that stores the same key, and only that key', () => {
    const value = storedValue({ key: KEY, read, fallback: { on: false }, follow: true });
    const listener = vi.fn();
    value.subscribe(listener);
    storageListeners.forEach((l) => l({ key: 'pantheon.other.v1', newValue: '{"on":true}' }));
    expect(value.get()).toEqual({ on: false });
    storageListeners.forEach((l) => l({ key: KEY, newValue: '{"on":true}' }));
    expect(value.get()).toEqual({ on: true });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('takes the fallback when another window stores text it cannot read', () => {
    const value = storedValue({ key: KEY, read, fallback: { on: false }, follow: true });
    value.set({ on: true });
    storageListeners.forEach((l) => l({ key: KEY, newValue: '{not json' }));
    expect(value.get()).toEqual({ on: false });
  });

  it('stores the newest value when a listener sets another one', () => {
    const value = storedValue({ key: KEY, read, fallback: { on: false } });
    value.subscribe(() => {
      if (value.get().on) value.set({ on: false });
    });
    value.set({ on: true });
    expect(value.get()).toEqual({ on: false });
    expect(stored.get(KEY)).toBe('{"on":false}');
  });

  it('keeps a value storage refuses in this window and reports the refusal once', () => {
    const report = vi.fn();
    onStorageFailure(report);
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota exceeded');
      },
      removeItem: () => {},
    });
    const value = storedValue({ key: KEY, read, fallback: { on: false } });
    value.set({ on: true });
    value.set({ on: false });
    value.set({ on: true });
    expect(value.get()).toEqual({ on: true });
    expect(report).toHaveBeenCalledTimes(1);
  });
});
