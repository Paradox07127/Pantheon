import { useSyncExternalStore } from 'react';

/** A value this computer keeps under one localStorage key, with the listeners that read it. */
interface StoredValue<T> {
  get: () => T;
  /** Takes the value, tells the listeners, then stores it; it still applies when storage is out of reach. */
  set: (next: T) => void;
  subscribe: (listener: () => void) => () => void;
  /** Tells the listeners again, for a value derived from this one that changed. */
  notify: () => void;
  useValue: () => T;
  /** Takes up the value another window stores under the key until the returned function is called. */
  followStorage: () => () => void;
}

interface StoredValueOptions<T> {
  key: string;
  /** The value from the stored text, null when none is stored. */
  read: (raw: string | null) => T;
  /** The value when storage is out of reach or read throws. */
  fallback: T;
  /** The text to store; null removes the key. JSON by default. */
  write?: (value: T) => string | null;
  /** Read when the key holds nothing. */
  earlierKey?: string;
  /** Follows other windows for as long as the page lives. */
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
    } catch {
      // The value still applies for this session.
    }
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
