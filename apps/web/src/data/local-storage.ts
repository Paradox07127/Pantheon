let failed = false;
let report: (() => void) | undefined;

export function onStorageFailure(listener: () => void): void {
  report = listener;
  if (failed) listener();
}

export function reportStorageFailure(): void {
  if (failed) return;
  failed = true;
  report?.();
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
