import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { useId: 'palette' }),
);
import { paletteSections, type PaletteItem } from '@/components/palette';

const item = (id: string, group: PaletteItem['group'], label = id): PaletteItem => ({
  id,
  group,
  label,
  run: () => {},
});
const ids = (items: PaletteItem[]) => items.map((i) => i.id);

afterEach(() => vi.unstubAllGlobals());

describe('palette ranking', () => {
  it('ranks a prefix over a word start over a substring over a subsequence', () => {
    const items = [
      item('subsequence', 'session', 'Grant a tea'),
      item('substring', 'session', 'Tailgate'),
      item('none', 'session', 'Other'),
      item('word', 'action', 'Open gate'),
      item('prefix', 'screen', 'Gate keeper'),
    ];
    expect(ids(paletteSections(items, 'gate').flatMap((s) => s.items))).toEqual([
      'prefix',
      'word',
      'substring',
      'subsequence',
    ]);
  });
});
