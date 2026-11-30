import { useSyncExternalStore } from 'react';

interface StoredValue<T> {
  get: () => T;
  set: (next: T) => void;
  subscribe: (listener: () => void) => () => void;
  notify: () => void;
  useValue: () => T;
  followStorage: () => () => void;
}

interface StoredValueOptions<T> {
  key: string;
  read: (raw: string | null) => T;
  fallback: T;
  write?: (value: T) => string | null;
  earlierKey?: string;
  follow?: boolean;
}

export function storedValue<T>({
  key,
  read,
  fallback,
  write = (value) => JSON.stringify(value),
  earlierKey,
  follow = false,
}: StoredValueOptions<T>): StoredValue<T> {
  const readOr = (raw: () => string | null): T => {
    try {
      return read(raw());
    } catch {
      return fallback;
    }
  };
  let value = readOr(() => {
    const raw = localStorage.getItem(key);
    return raw === null && earlierKey ? localStorage.getItem(earlierKey) : raw;
  });
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  const get = () => value;
  const set = (next: T) => {
    value = next;
    try {
      const text = write(next);
      if (text === null) localStorage.removeItem(key);
      else localStorage.setItem(key, text);
    } catch {}
    notify();
  };
  const followStorage = () => {
    if (typeof window === 'undefined') return () => {};
    const take = (e: StorageEvent) => {
      if (e.key !== key) return;
      value = readOr(() => e.newValue);
      notify();
    };
    window.addEventListener('storage', take);
    return () => window.removeEventListener('storage', take);
  };
  if (follow) followStorage();
  return {
    get,
    set,
    subscribe,
    notify,
    useValue: () => useSyncExternalStore(subscribe, get, get),
    followStorage,
  };
}
