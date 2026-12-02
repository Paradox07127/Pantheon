import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { nativeEnvironment } from '@pantheon/adapters';
import {
  cachedDriverConfig,
  type ConfigMiss,
  DRIVER_PATTERN,
  RECHECK_INTERVAL_MS,
} from './git-config-cache.js';
import { onWslAutomount, wslAutomountRoot, wslDrivePath } from './wsl-mount.js';

export interface GitResult {
  exit_code: number | null;
  stdout: Buffer;
  stderr: Buffer;
  error?: string;
}

export const nulList = (output: Buffer | string) => output.toString().split('\0').filter(Boolean);

export function gitFailure(result: GitResult, firstLine = true): string {
  const failure = result.stderr.toString().trim() || result.error || 'Git command failed';
  return firstLine ? failure.split('\n')[0]! : failure;
}

export interface GitExecutionOptions {
  before_spawn?: () => void;
  on_spawn?: (child: ChildProcess) => void;
  timeout_ms?: number;
  max_buffer?: number;
  work_tree?: string;
  env?: NodeJS.ProcessEnv;
}

export function runGit(
  cwd: string,
  args: string[],
  input: Buffer | undefined,
  _asynchronous: true,
  execution: GitExecutionOptions = {},
): Promise<GitResult> {
  const metadata = execution.env?.GIT_DIR === undefined ? ownMetadata(cwd) : undefined;
  if (metadata && existsSync(path.join(metadata, 'commondir'))) {
    const error = `sandbox_path_replaced: The checkout's .git has a commondir file: ${metadata}`;
    const refused = { exit_code: null, stdout: Buffer.alloc(0), stderr: Buffer.from(error), error };
    return Promise.resolve(refused);
  }
  const linked = execution.env?.GIT_DIR === undefined ? driveLinkedWorktree(cwd) : undefined;
  const config = [
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'commit.gpgsign=false',
    ...(onDriveMount(cwd)
      ? ['-c', 'core.autocrlf=input', '-c', 'core.checkStat=minimal', '-c', 'core.trustctime=false']
      : ['-c', 'core.autocrlf=false']),
    '-c',
    'maintenance.auto=false',
    '-c',
    'gc.auto=0',
    '-c',
    'log.showSignature=false',
    '-c',
    'gpg.program=/usr/bin/false',
    '-c',
    'gpg.openpgp.program=/usr/bin/false',
    '-c',
    'gpg.x509.program=/usr/bin/false',
    '-c',
    'gpg.ssh.program=/usr/bin/false',
  ];
  const env = {
    ...nativeEnvironment(),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    ...(metadata ? { GIT_DIR: metadata, GIT_COMMON_DIR: metadata } : {}),
    ...linked,
    ...(execution.work_tree ? { GIT_WORK_TREE: execution.work_tree } : {}),
    LC_ALL: 'C',
    GIT_AUTHOR_NAME: 'Pantheon Check',
    GIT_AUTHOR_EMAIL: 'check@example.invalid',
    GIT_COMMITTER_NAME: 'Pantheon Check',
    GIT_COMMITTER_EMAIL: 'check@example.invalid',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
    ...execution.env,
  };
  const execute = (
    command: string[],
    data?: Buffer,
    overrides: string[] = [],
  ): Promise<GitResult> => {
    const options = {
      cwd,
      env: {
        ...env,
        GIT_CONFIG_COUNT: String(overrides.length),
        ...Object.fromEntries(
          overrides.flatMap((key, index) => [
            [`GIT_CONFIG_KEY_${index}`, key],
            [
              `GIT_CONFIG_VALUE_${index}`,
              key.endsWith('.required')
                ? 'false'
                : key.startsWith('merge.')
                  ? '/usr/bin/false'
                  : '',
            ],
          ]),
        ),
      },
      shell: false,
      timeout: execution.timeout_ms ?? 120000,
      killSignal: 'SIGKILL' as const,
    };
    if (execution.on_spawn)
      return new Promise((resolve) => {
        execution.before_spawn?.();
        const child = spawn('git', [...config, ...command], {
          cwd,
          env: options.env,
          detached: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const output: Buffer[] = [],
          errors: Buffer[] = [];
        let outputSize = 0,
          errorSize = 0,
          failure: string | undefined;
        const limit = execution.max_buffer ?? 64 * 1024 * 1024;
        const kill = (reason: string) => {
          failure ??= reason;
          try {
            if (child.pid) process.kill(-child.pid, 'SIGKILL');
          } catch {}
        };
        const timer =
          options.timeout > 0
            ? setTimeout(() => kill('Git operation timed out'), options.timeout)
            : undefined;
        child.stdout.on('data', (chunk: Buffer) => {
          outputSize += chunk.length;
          if (outputSize > limit) kill('Git output exceeded its bound');
          else output.push(chunk);
        });
        child.stderr.on('data', (chunk: Buffer) => {
          errorSize += chunk.length;
          if (errorSize > limit) kill('Git output exceeded its bound');
          else errors.push(chunk);
        });
        child.on('error', (error) => {
          failure = String(error);
        });
        child.once('close', (code) => {
          clearTimeout(timer);
          resolve({
            exit_code: failure ? null : code,
            stdout: Buffer.concat(output),
            stderr: Buffer.concat(errors),
            error: failure,
          });
        });
        child.stdin.on('error', () => {});
        child.stdin.end(data);
        try {
          execution.on_spawn!(child);
        } catch (error) {
          kill(String(error));
        }
      });
    return new Promise((resolve) => {
      execution.before_spawn?.();
      const child = execFile(
        'git',
        [...config, ...command],
        {
          ...options,
          encoding: 'buffer',
          maxBuffer: execution.max_buffer ?? 64 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          resolve({
            exit_code: error ? (typeof error.code === 'number' ? error.code : null) : 0,
            stdout,
            stderr,
            error: error ? String(error) : undefined,
          });
        },
      );
      child.stdin?.on('error', () => {});
      child.stdin?.end(data);
      execution.on_spawn?.(child);
    });
  };
  const command = [...args];
  const subcommand = command[command[0] === '--literal-pathspecs' ? 1 : 0]!;
  const neutralized = [
    'diff',
    'diff-files',
    'diff-index',
    'diff-tree',
    'show',
    'log',
    'format-patch',
  ].includes(subcommand)
    ? ['--no-ext-diff', '--no-textconv']
    : subcommand === 'blame'
      ? ['--no-textconv']
      : [];
  if (neutralized.length) {
    const separator = command.indexOf('--');
    command.splice(separator === -1 ? command.length : separator, 0, ...neutralized);
  }
  const run = (overrides: string[]) => execute(command, input, overrides);
  const query = () =>
    execute(['config', '--null', '--name-only', '--get-regexp', DRIVER_PATTERN]).then((result) =>
      result.exit_code !== 0 && result.exit_code !== 1
        ? result
        : run([...new Set(nulList(result.stdout))]),
    );
  const cached = Object.keys(execution.env ?? {}).some(
    (key) =>
      key.startsWith('GIT_') &&
      key !== 'GIT_INDEX_FILE' &&
      key !== 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  )
    ? undefined
    : cachedDriverConfig(cwd, execution.work_tree);
  if (!cached) return query();
  if ('overrides' in cached) return run(cached.overrides);
  const probe = (miss: ConfigMiss, learned = () => {}) =>
    execute([
      'rev-parse',
      '--path-format=absolute',
      '--git-dir',
      '--git-common-dir',
      '--show-toplevel',
    ]).then((located) => {
      if (located.exit_code !== 0 || !miss.located(located.stdout.toString())) {
        learned();
        return query();
      }
      return execute(['config', '--null', '--show-origin', '--list']).then((listed) => {
        const overrides = listed.exit_code === 0 ? miss.listed(listed.stdout) : undefined;
        learned();
        return overrides ? run(overrides) : query();
      });
    });
  const pending = learning.get(cached.key);
  if (pending)
    return pending.then(() => {
      const again = cachedDriverConfig(cwd, execution.work_tree);
      if (!again) return query();
      return 'overrides' in again ? run(again.overrides) : probe(again);
    });
  let finish!: () => void;
  const learned = new Promise<void>((resolve) => (finish = resolve));
  learning.set(cached.key, learned);
  const done = () => {
    if (learning.get(cached.key) === learned) learning.delete(cached.key);
    finish();
  };
  const result = probe(cached, done);
  result.then(done, done);
  return result;
}

const learning = new Map<string, Promise<void>>();

const driveMounts = new Map<string, { value: boolean; checked: number }>();

function onDriveMount(cwd: string): boolean {
  const root = wslAutomountRoot();
  if (root === undefined) return false;
  const now = performance.now();
  const previous = driveMounts.get(cwd);
  if (previous && now - previous.checked < RECHECK_INTERVAL_MS) return previous.value;
  const value = onWslAutomount(cwd, root);
  driveMounts.delete(cwd);
  if (driveMounts.size >= 256) driveMounts.delete(driveMounts.keys().next().value!);
  driveMounts.set(cwd, { value, checked: now });
  return value;
}

function ownMetadata(cwd: string): string | undefined {
  const metadata = path.resolve(cwd, '.git');
  try {
    return statSync(metadata).isDirectory() ? metadata : undefined;
  } catch {
    return undefined;
  }
}

function driveLinkedWorktree(cwd: string): Record<string, string> | undefined {
  const root = wslAutomountRoot();
  if (root === undefined) return undefined;
  const dotGit = path.resolve(cwd, '.git');
  try {
    if (!statSync(dotGit).isFile()) return undefined;
    const link = /^gitdir: (.+?)[\r\n]*$/s.exec(readFileSync(dotGit, 'utf8'))?.[1];
    const mapped = link && wslDrivePath(link, root);
    if (!mapped) return undefined;
    const gitdir = realpathSync(mapped);
    const commondir = path.join(gitdir, 'commondir');
    const common = existsSync(commondir)
      ? wslDrivePath(readFileSync(commondir, 'utf8').replace(/[\r\n]+$/, ''), root)
      : undefined;
    return {
      GIT_DIR: gitdir,
      GIT_WORK_TREE: path.resolve(cwd),
      ...(common ? { GIT_COMMON_DIR: realpathSync(common) } : {}),
    };
  } catch {
    return undefined;
  }
}

const INDEX_LOCK_WAITS_MS = [200, 400, 800];

export async function retryingIndexLock<T>(
  attempt: () => Promise<T>,
  output: (result: T) => string,
): Promise<T> {
  let result = await attempt();
  for (const wait of INDEX_LOCK_WAITS_MS) {
    if (!/index\.lock': File exists/.test(output(result))) break;
    await new Promise((resolve) => setTimeout(resolve, wait));
    result = await attempt();
  }
  return result;
}
