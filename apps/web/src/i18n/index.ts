import { createIntl, createIntlCache, IntlErrorCode, type IntlShape } from '@formatjs/intl';
import type { UiLocale, UiLocaleChoice } from '@pantheon/protocol';
import { readStorage, writeStorage } from '../data/local-storage';

export type Locale = UiLocale;
export type LocaleChoice = UiLocaleChoice;
export const LOCALES: readonly Locale[] = ['en', 'zh-CN'];
export const LOCALE_NAMES: Record<Locale, string> = { en: 'English', 'zh-CN': '简体中文' };

export interface Message {
  id: string;
  defaultMessage: string;
  description?: string;
}

type Values = Record<string, string | number | boolean | Date | null | undefined>;

const cache = createIntlCache();
const make = (locale: Locale, messages: Record<string, string>): IntlShape =>
  createIntl(
    {
      locale,
      defaultLocale: 'en',
      messages,
      onError: (error) => {
        if (error.code !== IntlErrorCode.MISSING_TRANSLATION) console.error(error);
      },
    },
    cache,
  );
const shared = globalThis as { pantheonIntl?: IntlShape };
let intl = shared.pantheonIntl ?? make('en', {});

export function t(message: Message, values?: Values): string {
  return intl.formatMessage(message, values);
}

export const currentLocale = (): Locale => intl.locale as Locale;

const matchLocale = (tag: string): Locale | null => {
  const lower = tag.toLowerCase();
  if (lower === 'zh' || lower.startsWith('zh-hans') || lower.startsWith('zh-cn')) return 'zh-CN';
  if (lower === 'en' || lower.startsWith('en-')) return 'en';
  return null;
};

export function resolveLocale(choice: LocaleChoice, preferred: readonly string[]): Locale {
  if (choice !== 'system') return choice;
  for (const tag of preferred) {
    const locale = matchLocale(tag);
    if (locale) return locale;
  }
  return 'en';
}

export function setLocaleSync(locale: Locale, messages: Record<string, string>): void {
  intl = shared.pantheonIntl = make(locale, messages);
}

const catalogs = import.meta.glob<Record<string, string>>('./locales/*/*.json', {
  import: 'default',
});

export async function loadLocale(locale: Locale): Promise<void> {
  const files = Object.entries(catalogs).filter(([file]) =>
    file.startsWith(`./locales/${locale}/`),
  );
  const parts = await Promise.all(files.map(([, load]) => load()));
  setLocaleSync(locale, Object.assign({}, ...parts));
  document.documentElement.lang = locale;
}

const LOCALE_KEY = 'pantheon.locale';
let choice: LocaleChoice = 'system';

export const localeChoice = (): LocaleChoice => choice;

export async function startLocale(): Promise<void> {
  const bridge = window.pantheon;
  if (bridge) {
    choice = bridge.locale.choice;
    return loadLocale(bridge.locale.resolved);
  }
  const stored = readStorage(LOCALE_KEY);
  choice = stored === 'en' || stored === 'zh-CN' ? stored : 'system';
  return loadLocale(resolveLocale(choice, navigator.languages));
}

export function chooseLocale(choice: LocaleChoice): Promise<unknown> | undefined {
  if (window.pantheon) return window.pantheon.setLocale(choice);
  writeStorage(LOCALE_KEY, choice);
  location.reload();
}
