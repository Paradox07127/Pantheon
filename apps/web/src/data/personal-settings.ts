import { chooseLocale, localeChoice, LOCALES, type LocaleChoice } from '../i18n';
import {
  getOverrides,
  readShortcutOverrides,
  setShortcutOverrides,
  SHORTCUTS,
  type ShortcutOverrides,
} from '../lib/shortcuts';
import { ipcFailure } from '../screens/settings/editors';
import { useShell, type Theme } from '../store';
import { getDiffPrefs, readDiffPrefs, setDiffPrefs, type DiffPrefs } from './diff-prefs';
import {
  ACCENTS,
  getAccent,
  getAppearance,
  getLayout,
  getLook,
  readAppearance,
  readLayout,
  readLook,
  saveLayout,
  setAccent,
  setAppearance,
  setLayout,
  setLook,
  type Accent,
  type Appearance,
  type Layout,
  type Look,
} from './layout';
import {
  getNotificationPrefs,
  readNotificationPrefs,
  setNotificationPrefs,
  type NotificationPrefs,
} from './notifications';
import {
  getSessionDisplay,
  readSessionDisplay,
  setSessionDisplay,
  type SessionDisplay,
} from './session-display';
import { storedValue } from './stored-value';

export interface PersonalSettings {
  version: 1;
  appearance: Appearance;
  look: Look;
  notifications: NotificationPrefs;
  shortcuts: ShortcutOverrides;
  diff: DiffPrefs;
  session_display: SessionDisplay;
  accent?: Accent;
  theme?: Theme;
  layout?: Layout;
  locale?: LocaleChoice;
}

export function personalSettings(): PersonalSettings {
  return {
    version: 1,
    appearance: getAppearance(),
    look: getLook(),
    notifications: getNotificationPrefs(),
    shortcuts: getOverrides(),
    diff: getDiffPrefs(),
    session_display: getSessionDisplay(),
    accent: getAccent(),
    theme: useShell.getState().theme,
    layout: getLayout(),
    locale: localeChoice(),
  };
}

const THEMES: readonly Theme[] = ['light', 'dark', 'system'];
const LOCALE_CHOICES: readonly LocaleChoice[] = ['system', ...LOCALES];

export const exportPersonalSettings = (): string => JSON.stringify(personalSettings(), null, 2);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function kept(given: unknown, read: unknown): boolean {
  if (!isRecord(read)) return Object.is(given, read);
  if (!isRecord(given)) return false;
  return Object.entries(read).every(([key, value]) => !(key in given) || kept(given[key], value));
}

function section<T>(given: unknown, reader: (raw: string) => T): T | null {
  if (!isRecord(given)) return null;
  const read = reader(JSON.stringify(given));
  return kept(given, read) ? read : null;
}

function oneOf<T>(
  file: Record<string, unknown>,
  key: string,
  known: readonly T[],
): T | undefined | null {
  if (!(key in file)) return undefined;
  return known.includes(file[key] as T) ? (file[key] as T) : null;
}

function shortcutsSection(given: unknown): ShortcutOverrides | null {
  if (!isRecord(given)) return null;
  const read = readShortcutOverrides(JSON.stringify(given));
  const all = read as Record<string, string | undefined>;
  return SHORTCUTS.every(({ id }) => !(id in given) || all[id] === given[id]) ? read : null;
}

function readPersonalSettings(text: string): PersonalSettings | null {
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(file) || file.version !== 1) return null;
  const appearance = section(file.appearance, readAppearance);
  const look = section(file.look, readLook);
  const notifications = section(file.notifications, readNotificationPrefs);
  const shortcuts = shortcutsSection(file.shortcuts);
  const diff = section(file.diff, readDiffPrefs);
  const display = section(file.session_display, readSessionDisplay);
  if (!appearance || !look || !notifications || !shortcuts || !diff || !display) return null;
  const accent = oneOf(file, 'accent', ACCENTS);
  const theme = oneOf(file, 'theme', THEMES);
  const locale = oneOf(file, 'locale', LOCALE_CHOICES);
  const layout = 'layout' in file ? section(file.layout, readLayout) : undefined;
  if (accent === null || theme === null || locale === null || layout === null) return null;
  return {
    version: 1,
    appearance,
    look,
    notifications,
    shortcuts,
    diff,
    session_display: display,
    accent,
    theme,
    layout,
    locale,
  };
}

export function importPersonalSettings(text: string): boolean {
  const settings = readPersonalSettings(text);
  if (!settings) return false;
  setAppearance(settings.appearance);
  setLook(settings.look);
  setNotificationPrefs(settings.notifications);
  setShortcutOverrides(settings.shortcuts);
  setDiffPrefs(settings.diff);
  setSessionDisplay(settings.session_display);
  if (settings.accent !== undefined && settings.accent !== getAccent()) setAccent(settings.accent);
  if (settings.theme !== undefined) useShell.getState().setTheme(settings.theme);
  if (settings.layout !== undefined) {
    setLayout(settings.layout);
    saveLayout();
  }
  const { locale } = settings;
  if (locale !== undefined && locale !== localeChoice())
    void chooseLocale(locale)?.catch(ipcFailure);
  return true;
}

const SETUP_DONE_KEY = 'pantheon.setup-done.v1';

const setupDone = storedValue({
  key: SETUP_DONE_KEY,
  read: (raw) => raw === 'true',
  fallback: false,
});
export const getSetupDone = setupDone.get;

export function finishSetup() {
  if (setupDone.get()) return;
  setupDone.set(true);
}

export function useSetupDone(): boolean {
  return setupDone.useValue();
}
