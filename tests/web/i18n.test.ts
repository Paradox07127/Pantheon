import { afterEach, describe, expect, it } from 'vitest';
import { resolveLocale, setLocaleSync } from '@/i18n';
import { zhCatalog } from './i18n-setup.js';

afterEach(() => setLocaleSync('zh-CN', zhCatalog()));

describe('interface language', () => {
  it.each<[string, [Parameters<typeof resolveLocale>[0], string[], string][]]>([
    ['shows English when nothing is chosen on an English system', [['system', ['en-US'], 'en']]],
    [
      'shows English on a system language without a catalog',
      [
        ['system', ['fr-FR'], 'en'],
        ['system', [], 'en'],
      ],
    ],
    [
      'takes the first preferred language that has a catalog',
      [['system', ['fr-FR', 'zh-Hant-TW', 'zh-Hans-CN', 'en-US'], 'zh-CN']],
    ],
    [
      'keeps a chosen language whatever the system prefers',
      [
        ['en', ['zh-Hans-CN'], 'en'],
        ['zh-CN', ['en-US'], 'zh-CN'],
      ],
    ],
  ])('%s', (_name, cases) => {
    for (const [chosen, system, shown] of cases) expect(resolveLocale(chosen, system)).toBe(shown);
  });
});
