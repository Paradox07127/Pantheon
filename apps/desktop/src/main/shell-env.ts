import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

interface ShellOptions {
  shell?: string;
  timeout?: number;
}

export const parseShellPath = (stdout: string, marker: string): string | undefined => {
  const start = stdout.indexOf(marker);
  if (start === -1) return undefined;
  const end = stdout.indexOf(marker, start + marker.length);
  if (end === -1) return undefined;
  const value = stdout.slice(start + marker.length, end);
  return value && !value.includes('\n') ? value : undefined;
};

export const captureShellPath = ({
  shell = process.env.SHELL || '/bin/zsh',
  timeout = 5000,
}: ShellOptions = {}): Promise<string | undefined> => {
  const marker = `__PANTHEON_PATH_${randomUUID()}__`;
  const command = `printf '%s%s%s' '${marker}' "$PATH" '${marker}'`;
  const csh = ['csh', 'tcsh'].includes(path.basename(shell));
  const group = process.platform !== 'win32';
  return new Promise((resolve) => {
    const child = spawn(shell, csh ? ['-l'] : ['-ilc', command], {
      env: { ...process.env, TERM: 'dumb' },
      stdio: ['pipe', 'pipe', 'ignore'],
      detached: group,
    });
    let stdout = '';
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    const done = () => {
      clearTimeout(timer);
      resolve(parseShellPath(stdout, marker));
    };
    const timer = setTimeout(() => {
      try {
        if (group) process.kill(-child.pid!, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {}
      done();
    }, timeout);
    child.on('error', done);
    child.on('close', done);
    if (csh) child.stdin!.on('error', () => {}).end(command);
  });
};

export async function shellPath(
  cacheFile: string,
  options: ShellOptions = {},
): Promise<string | undefined> {
  let cached: string | undefined;
  try {
    const value: unknown = JSON.parse(readFileSync(cacheFile, 'utf8')).path;
    if (typeof value === 'string' && value) cached = value;
  } catch {}
  const refresh = captureShellPath(options).then((captured) => {
    if (captured === undefined) return undefined;
    try {
      mkdirSync(path.dirname(cacheFile), { recursive: true });
      writeFileSync(cacheFile, JSON.stringify({ path: captured }));
    } catch {}
    return captured;
  });
  if (cached !== undefined) return cached;
  return (await refresh) ?? process.env.PATH;
}
