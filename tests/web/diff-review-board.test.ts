import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { mount, nodes, text, unmountAll } from './web-hook-host.js';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
import { DiffFiles, type DiffRead } from '@/components/DiffReview';
import { DEFAULT_DIFF_PREFS, setDiffPrefs } from '@/data/diff-prefs';

const file = (path: string, lines: string[]) => [
  `diff --git a/${path} b/${path}`,
  `--- a/${path}`,
  `+++ b/${path}`,
  '@@ -1,3 +1,3 @@',
  ...lines,
];
const read = (files: Record<string, string[]>): DiffRead => ({
  data: {
    files: Object.keys(files).map((path) => ({ path, additions: 1, deletions: 1 })),
    patch: `${Object.entries(files)
      .flatMap(([path, lines]) => file(path, lines))
      .join('\n')}\n`,
    truncated: false,
  },
  error: null,
  reload() {},
});
const changed = [' keep', '-old one', '-old two', '+new one', ' tail'];

const props = (tree: ReactNode, test: (p: any) => boolean) =>
  nodes(tree)
    .map((n) => n.props)
    .filter(test);
const labelled = (tree: ReactNode, label: string) => props(tree, (p) => p['aria-label'] === label);
const has = (p: any, name: string) =>
  typeof p.className === 'string' && p.className.split(' ').includes(name);

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
});
afterEach(() => {
  unmountAll();
  setDiffPrefs(DEFAULT_DIFF_PREFS);
  vi.unstubAllGlobals();
});

it('counts the files marked viewed from the list or from the file header', () => {
  const h = mount(() => DiffFiles({ diff: read({ 'a.ts': changed, 'b.ts': changed }) }));
  const progress = () => text(props(h.value, (p) => has(p, 'df-seen'))[0].children);
  expect(progress()).toBe('已看 0 / 2');
  const boxes = labelled(h.value, '标为已看 a.ts');
  expect(boxes).toHaveLength(2);
  expect(boxes.every((p) => p.type === 'checkbox' && p.checked === false)).toBe(true);
  boxes[0].onChange({ target: { checked: true } });
  h.render();
  expect(progress()).toBe('已看 1 / 2');
  expect(labelled(h.value, '标为已看 a.ts').map((p) => p.checked)).toEqual([true, true]);
  labelled(h.value, '标为已看 b.ts')[1].onChange({ target: { checked: true } });
  h.render();
  expect(progress()).toBe('已看 2 / 2');
  labelled(h.value, '标为已看 a.ts')[1].onChange({ target: { checked: false } });
  h.render();
  expect(progress()).toBe('已看 1 / 2');
});
