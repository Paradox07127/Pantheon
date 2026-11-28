import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Kept out of index.ts: the web bundle imports index and cannot load node:os.

/** The daemon's data directory; its parent holds Pantheon's other folders, so on Linux it is not XDG_DATA_HOME itself. */
export function defaultDataDirectory(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  if (platform === 'linux')
    return path.join(env.XDG_DATA_HOME || path.join(home, '.local/share'), 'pantheon', 'data');
  return path.join(home, 'Library/Application Support/Pantheon');
}

/** Electron's userData folder for the desktop app. */
export function defaultDesktopUserDataDirectory(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  if (platform === 'linux')
    return (
      env.PANTHEON_DESKTOP_DATA_DIR ||
      path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Pantheon Desktop')
    );
  // Electron's appData on Windows.
  if (platform === 'win32')
    return path.join(env.APPDATA || path.join(home, 'AppData/Roaming'), 'Pantheon Desktop');
  return path.join(home, 'Library/Application Support/Pantheon Desktop');
}

/** The daemon's data directory: the given one, else PANTHEON_DATA_DIR, else the default. */
export const resolveDataDirectory = (given?: string): string =>
  path.resolve(given ?? process.env.PANTHEON_DATA_DIR ?? defaultDataDirectory());

/** The desktop app's userData folder; inside PANTHEON_DATA_DIR when that is set, unless Linux names it in PANTHEON_DESKTOP_DATA_DIR. */
export const resolveDesktopUserDataDirectory = (): string =>
  process.platform === 'linux' && process.env.PANTHEON_DESKTOP_DATA_DIR
    ? process.env.PANTHEON_DESKTOP_DATA_DIR
    : process.env.PANTHEON_DATA_DIR
      ? path.join(path.resolve(process.env.PANTHEON_DATA_DIR), 'desktop')
      : defaultDesktopUserDataDirectory();

/** What the running daemon writes to daemon.json in its data directory. */
export interface DaemonManifest {
  protocol_version: number;
  pid: number;
  started_at: string;
  url: string;
  token_file: string;
}

export const daemonManifestFile = (directory: string): string =>
  path.join(directory, 'daemon.json');

/** The daemon's manifest; undefined when daemon.json cannot be read or is not a JSON object. */
export function readDaemonManifest(directory: string): DaemonManifest | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(daemonManifestFile(directory), 'utf8'));
    return typeof value === 'object' && value !== null ? (value as DaemonManifest) : undefined;
  } catch {
    return undefined;
  }
}

/** Writes text to file through a uniquely named temporary file beside it, so a failed write leaves the old file whole. */
export function replaceFile(file: string, text: string, options: { mode?: number } = {}): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: options.mode, flag: 'wx' });
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}
