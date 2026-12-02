import { readFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Theme } from '@/store';

const web = path.resolve(import.meta.dirname, '../../apps/web');
const html = readFileSync(path.join(web, 'index.html'), 'utf8');
const head = html.slice(0, html.indexOf('</head>'));

/** The inline script in the page head, run against the given storage and system scheme. */
function firstFrameDark(storage: Pick<Storage, 'getItem'>, prefersDark: boolean): boolean {
  const script = /<script>([\s\S]*?)<\/script>/.exec(head)?.[1];
  expect(script).toBeTruthy();
  const classes = new Set<string>();
  runInNewContext(script!, {
    localStorage: storage,
    matchMedia: (query: string) => ({
      matches: query === '(prefers-color-scheme: dark)' && prefersDark,
    }),
    document: { documentElement: { classList: { add: (name: string) => classes.add(name) } } },
  });
  return classes.has('dark');
}

afterEach(() => vi.unstubAllGlobals());

describe('the first frame of the page', () => {
  it('is dark exactly when the shell store resolves the stored theme dark', async () => {
    const items = new Map<string, string>();
    const storage = {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
    };
    vi.stubGlobal('localStorage', storage);
    const { readTheme, resolveTheme, useShell } = await import('@/store');
    const unreadable = {
      getItem: () => {
        throw new Error('storage is off');
      },
    };
    for (const theme of [null, 'light', 'dark', 'system'] as (Theme | null)[]) {
      items.clear();
      if (theme) useShell.getState().setTheme(theme);
      for (const store of [storage, unreadable])
        for (const prefersDark of [false, true])
          expect(
            firstFrameDark(store, prefersDark),
            `${store === storage ? (theme ?? 'nothing') : 'unreadable'} stored, system ${prefersDark ? 'dark' : 'light'}`,
          ).toBe(resolveTheme(readTheme(store), prefersDark) === 'dark');
    }
  });
});
