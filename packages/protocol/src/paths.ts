import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function defaultDataDirectory(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  if (platform === 'linux')
    return path.join(env.XDG_DATA_HOME || path.join(home, '.local/share'), 'pantheon', 'data');
  return path.join(home, 'Library/Application Support/Pantheon');
}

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
  if (platform === 'win32')
    return path.join(env.APPDATA || path.join(home, 'AppData/Roaming'), 'Pantheon Desktop');
  return path.join(home, 'Library/Application Support/Pantheon Desktop');
}

export const resolveDataDirectory = (given?: string): string =>
  path.resolve(given ?? process.env.PANTHEON_DATA_DIR ?? defaultDataDirectory());

export const resolveDesktopUserDataDirectory = (): string =>
  process.platform === 'linux' && process.env.PANTHEON_DESKTOP_DATA_DIR
    ? process.env.PANTHEON_DESKTOP_DATA_DIR
    : process.env.PANTHEON_DATA_DIR
      ? path.join(path.resolve(process.env.PANTHEON_DATA_DIR), 'desktop')
      : defaultDesktopUserDataDirectory();

export interface DaemonManifest {
  protocol_version: number;
  pid: number;
  started_at: string;
  url: string;
  token_file: string;
}

export const daemonManifestFile = (directory: string): string =>
  path.join(directory, 'daemon.json');

export function readDaemonManifest(directory: string): DaemonManifest | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(daemonManifestFile(directory), 'utf8'));
    return typeof value === 'object' && value !== null ? (value as DaemonManifest) : undefined;
  } catch {
    return undefined;
  }
}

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
