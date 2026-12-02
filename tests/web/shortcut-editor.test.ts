import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import { HookHost, find, mount, nodes, text, unmountAll } from './web-hook-host.js';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
import { ShortcutSettings } from '@/components/Shortcuts';
import {
  keyText,
  readShortcutOverrides,
  setShortcutOverrides,
  setShortcut,
  shortcutKeys,
  SHORTCUTS,
  SHORTCUTS_KEY,
  useShortcut,
} from '@/lib/shortcuts';

type Listener = (e: KeyboardEvent) => void;

let stored: Map<string, string>;
let listeners: Listener[];
let setMenuShortcuts: ReturnType<typeof vi.fn>;

beforeEach(() => {
  stored = new Map();
  listeners = [];
  setMenuShortcuts = vi.fn(async () => ({ ok: true, value: null }));
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  });
  vi.stubGlobal('window', {
    addEventListener: (type: string, fn: Listener) => type === 'keydown' && listeners.push(fn),
    removeEventListener: (type: string, fn: Listener) => {
      if (type === 'keydown') listeners = listeners.filter((l) => l !== fn);
    },
    pantheon: { setMenuShortcuts },
  });
  vi.stubGlobal('navigator', { userAgent: 'Macintosh' });
});
afterEach(() => {
  page = null;
  // Leaving the page ends a recording and clears the search.
  unmountAll();
  setShortcutOverrides({});
  vi.unstubAllGlobals();
});

const keyEvent = (key: string, mods: Partial<KeyboardEvent> = {}) =>
  ({
    key,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    ...mods,
  }) as unknown as KeyboardEvent;

const press = (key: string, mods: Partial<KeyboardEvent> = {}) => {
  const e = keyEvent(key, mods);
  for (const listener of [...listeners]) listener(e);
  return e.preventDefault as ReturnType<typeof vi.fn>;
};

const label = (id: string) => SHORTCUTS.find((s) => s.id === id)!.label;
let page: HookHost<ReactNode> | null = null;
const editor = () => {
  page ??= mount(() => ShortcutSettings() as ReactNode);
  return page.render();
};
const rows = (tree: ReactNode) => nodes(tree).filter((n) => n.props.className === 'kset-row');
const sheetRows = (tree: ReactNode) => nodes(tree).filter((n) => n.type === 'tr');
const rowOf = (tree: ReactNode, id: string) =>
  [...rows(tree), ...sheetRows(tree)].find((r) => text(r).includes(label(id)))!;
const kbd = (row: ReactElement) => text(find(row, (n) => n.props.className === 'kbd'));
const recordButton = (row: ReactElement) => find(row, (n) => n.props['aria-pressed'] !== undefined);

describe('rebinding shortcuts', () => {
  it('moves the command palette from ⌘K to ⌘P without a restart and keeps it', () => {
    // In the desktop app the menu answers the palette's keys; a browser page answers them itself.
    (window as { pantheon?: unknown }).pantheon = undefined;
    const run = vi.fn();
    const h = mount(() => useShortcut('palette', run));
    expect(setShortcut('palette', 'Meta+P')).toBeNull();
    h.render();
    expect(press('k', { metaKey: true })).not.toHaveBeenCalled();
    expect(press('p', { metaKey: true })).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(shortcutKeys('palette')).toBe('Meta+P');
    expect(readShortcutOverrides(stored.get(SHORTCUTS_KEY)!)).toEqual({ palette: 'Meta+P' });
  });

  it('records the keys pressed on the row, and Esc cancels the recording', () => {
    recordButton(rowOf(editor(), 'palette')).props.onClick();
    expect(recordButton(rowOf(editor(), 'palette')).props['aria-pressed']).toBe(true);
    recordButton(rowOf(editor(), 'palette')).props.onKeyDown(keyEvent('Escape'));
    expect(recordButton(rowOf(editor(), 'palette')).props['aria-pressed']).toBe(false);
    expect(shortcutKeys('palette')).toBe('Meta+K');

    recordButton(rowOf(editor(), 'palette')).props.onClick();
    recordButton(rowOf(editor(), 'palette')).props.onKeyDown(keyEvent('Meta', { metaKey: true }));
    // A global entry takes no keys without ⌘, ⌃ or ⌥.
    recordButton(rowOf(editor(), 'palette')).props.onKeyDown(keyEvent('p'));
    expect(shortcutKeys('palette')).toBe('Meta+K');
    const e = keyEvent('p', { metaKey: true });
    recordButton(rowOf(editor(), 'palette')).props.onKeyDown(e);
    expect(e.stopPropagation).toHaveBeenCalled();
    expect(shortcutKeys('palette')).toBe('Meta+P');
    expect(kbd(rowOf(editor(), 'palette'))).toBe(keyText('Meta+P'));
  });

  it('reads back only known, rebindable entries with keys in aria notation', () => {
    expect(readShortcutOverrides('{bad')).toEqual({});
    expect(
      readShortcutOverrides(
        JSON.stringify({
          palette: 'Meta+P',
          nothing: 'Meta+Q',
          send: 'Meta+Enter',
          sidebar: 42,
          back: 'Meta+',
        }),
      ),
    ).toEqual({ palette: 'Meta+P' });
  });
});
