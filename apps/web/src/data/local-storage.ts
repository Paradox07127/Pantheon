import { t } from '../i18n';

let failed = false;
let report: ((title: string) => void) | undefined;

const title = () =>
  t({
    id: 'data.storage.unavailable',
    defaultMessage: "This window can't save to local storage. Changes here last until it closes.",
  });

export function onStorageFailure(listener: (title: string) => void): void {
  report = listener;
  if (failed) listener(title());
}

export function reportStorageFailure(): void {
  if (failed) return;
  failed = true;
  report?.(title());
}

export function writeStorage(key: string, text: string | null): boolean {
  try {
    if (text === null) localStorage.removeItem(key);
    else localStorage.setItem(key, text);
    return true;
  } catch {
    reportStorageFailure();
    return false;
  }
}

export function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    reportStorageFailure();
    return null;
  }
}
