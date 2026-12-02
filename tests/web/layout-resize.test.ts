import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, unmountAll } from './web-hook-host.js';
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);
import { Splitter, type SplitterProps } from '@/components/Splitter';
import { readLayout, resetLayout, setAppearance } from '@/data/layout';

type Listener = (e: any) => void;
let stored: Map<string, string>;
let writes: string[];
let windowListeners: Map<string, Set<Listener>>;

function stubWindow(innerWidth: number) {
  vi.stubGlobal('window', {
    innerWidth,
    matchMedia: () => ({ matches: false }),
    pantheon: { query: vi.fn(async () => ({ ok: true, value: [] })) },
    addEventListener: (type: string, fn: Listener) =>
      windowListeners.set(type, (windowListeners.get(type) ?? new Set()).add(fn)),
    removeEventListener: (type: string, fn: Listener) => windowListeners.get(type)?.delete(fn),
  });
}
const fire = (type: string, event: object) =>
  [...(windowListeners.get(type) ?? [])].forEach((fn) => fn(event));

beforeEach(() => {
  stored = new Map();
  writes = [];
  windowListeners = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => {
      writes.push(key);
      stored.set(key, value);
    },
    removeItem: (key: string) => void stored.delete(key),
  });
  vi.stubGlobal('document', {
    activeElement: null,
    addEventListener() {},
    removeEventListener() {},
  });
  vi.stubGlobal('HTMLElement', class {});
  stubWindow(1400);
  resetLayout();
  setAppearance({ inspector: 'auto', density: 'standard' });
  writes = [];
  stored.clear();
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

function splitter(over: Partial<SplitterProps> = {}) {
  const props: SplitterProps = {
    label: '调整侧栏宽度',
    value: 280,
    min: 200,
    max: 420,
    edge: 'right',
    onSize: vi.fn(),
    onCommit: vi.fn(),
    onToggle: vi.fn(),
    onReset: vi.fn(),
    ...over,
  };
  const h = mount(() => Splitter(props));
  return { props, el: () => h.value as any, h };
}

describe('splitter', () => {
  it('follows the pointer and stores only on release', () => {
    const { el, props, h } = splitter();
    el().props.onPointerDown({
      button: 0,
      clientX: 100,
      preventDefault() {},
      currentTarget: { focus() {} },
    });
    h.render();
    expect(el().props['data-dragging']).toBe(true);
    fire('pointermove', { clientX: 150 });
    fire('pointermove', { clientX: 60 });
    expect(vi.mocked(props.onSize).mock.calls.map(([w]) => w)).toEqual([330, 240]);
    expect(props.onCommit).not.toHaveBeenCalled();
    fire('pointerup', {});
    expect(props.onCommit).toHaveBeenCalledOnce();
    fire('pointermove', { clientX: 300 });
    expect(props.onSize).toHaveBeenCalledTimes(2);
  });
});

describe('stored layout', () => {
  it('reads the defaults for nothing stored and keeps widths in range', () => {
    expect(readLayout(null)).toEqual({
      sidebar: { collapsed: false, width: 248 },
      inspector: 400,
      collapse_sidebar_at_start: false,
    });
    expect(readLayout('{not json').inspector).toBe(400);
    expect(
      readLayout(JSON.stringify({ sidebar: { width: 900 }, inspector: 100, drawer: 10 })),
    ).toEqual({
      sidebar: { collapsed: false, width: 420 },
      inspector: 320,
      collapse_sidebar_at_start: false,
    });
  });
});
