import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { nativeEnvironment } from '@pantheon/adapters';
import {
  DomainError,
  NATIVE_ENV_ALLOWLIST,
  type Principal,
  type Project,
  type Session,
  type Workspace,
} from '@pantheon/domain';
import type { ImportCandidate } from '@pantheon/protocol';
import { checkedPath, projectAccess, resolvedPath, type ControlContext } from './context.js';
import { retryingIndexLock, runGit, type GitExecutionOptions, type GitResult } from './git.js';
import { onWslAutomount } from './wsl-mount.js';

export const PATCH_BOUND = 1024 * 1024;
export const TIME_BOUND = 10000;
export const BOUND = { max_buffer: 4 * PATCH_BOUND, timeout_ms: TIME_BOUND };
const LITERAL = '--literal-pathspecs';
const COMMIT_TIMEOUT_MS = 120000;

type Remote = ImportCandidate['remote'];

const remotes = new Map<string, Promise<Remote>>();

export interface GitCall {
  input?: Buffer;
  exit_codes?: (number | null)[];
  failure?: (result: GitResult) => Error;
  trim?: boolean;
}

export async function git(
  cwd: string,
  args: string[],
  execution: GitExecutionOptions = BOUND,
  call: GitCall = {},
): Promise<string> {
  const result = await runGit(cwd, args, call.input, true, execution);
  if (!(call.exit_codes ?? [0]).includes(result.exit_code)) {
    if (call.failure) throw call.failure(result);
    throw new DomainError('workspace_read_failed', result.error ?? result.stderr.toString());
  }
  const stdout = result.stdout.toString();
  return call.trim ? stdout.trim() : stdout;
}

export async function listedWorktrees(
  root: string,
): Promise<{ path: string; head_sha: string; branch: string | null }[]> {
  const listed: { path: string; head_sha: string; branch: string | null; gone?: boolean }[] = [];
  for (const line of (await git(root, ['worktree', 'list', '--porcelain', '-z'])).split('\0')) {
    if (line.startsWith('worktree '))
      listed.push({
        path: resolvedPath(line.slice('worktree '.length)),
        head_sha: '',
        branch: null,
      });
    const current = listed.at(-1);
    if (!current) continue;
    if (line.startsWith('HEAD ')) current.head_sha = line.slice('HEAD '.length);
    else if (line.startsWith('branch '))
      current.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
    else if (line === 'bare' || line.startsWith('prunable')) current.gone = true;
  }
  return listed.filter((worktree) => !worktree.gone && existsSync(worktree.path));
}

export function sessionWorktrees(
  ctx: ControlContext,
  projectId: string,
  root: string,
  listed: Awaited<ReturnType<typeof listedWorktrees>>,
): Map<string, Awaited<ReturnType<typeof listedWorktrees>>[number]> {
  return new Map(
    ctx.store
      .list<Session>('sessions')
      .filter((session) => session.project_id === projectId && session.workspace_id)
      .flatMap((session) => {
        const workspace = ctx.store.get<Workspace>('workspaces', session.workspace_id!);
        const worktree =
          workspace &&
          !workspace.removed_at &&
          listed.find((candidate) => candidate.path === workspace.path && candidate.path !== root);
        return worktree ? [[session.id, worktree] as const] : [];
      }),
  );
}

export interface UserGitResult {
  ok: boolean;
  code: number | string | null;
  stdout: Buffer;
  output: string;
}

export function userGit(
  root: string,
  args: string[],
  input?: Buffer,
  maxBuffer = 4 * PATCH_BOUND,
  env: NodeJS.ProcessEnv = {},
): Promise<UserGitResult> {
  return retryingIndexLock(
    () =>
      new Promise<UserGitResult>((resolve) => {
        const child = execFile(
          'git',
          [
            '-c',
            'maintenance.auto=false',
            '-c',
            'gc.auto=0',
            ...(onWslAutomount(root)
              ? [
                  '-c',
                  'core.autocrlf=input',
                  '-c',
                  'core.checkStat=minimal',
                  '-c',
                  'core.trustctime=false',
                ]
              : []),
            LITERAL,
            ...args,
          ],
          {
            cwd: root,
            env: {
              ...nativeEnvironment([
                ...NATIVE_ENV_ALLOWLIST,
                'SSH_AUTH_SOCK',
                'GNUPGHOME',
                'GPG_TTY',
              ]),
              ...env,
            },
            encoding: 'buffer',
            timeout: COMMIT_TIMEOUT_MS,
            killSignal: 'SIGKILL',
            maxBuffer,
          },
          (error, stdout, stderr) =>
            resolve({
              ok: !error,
              code: error ? (error.code ?? null) : 0,
              stdout,
              output: [
                stdout.toString(),
                stderr.toString(),
                error && !stderr.length ? error.message : '',
              ]
                .filter(Boolean)
                .join('\n')
                .trim(),
            }),
        );
        child.stdin?.on('error', () => {});
        child.stdin?.end(input);
      }),
    (result) => (result.ok ? '' : result.output),
  );
}

export function checkedSource(
  ctx: ControlContext,
  principal: Principal,
  projectId: string,
  sourcePath: string,
): string {
  projectAccess(ctx, principal, projectId, 'workspace.read');
  return checkedPath(ctx, ctx.store.must<Project>('projects', projectId), sourcePath);
}

export function sourceGit(
  ctx: ControlContext,
  principal: Principal,
  projectId: string,
  sourcePath: string,
) {
  const source = checkedSource(ctx, principal, projectId, sourcePath);
  return (
    args: string[],
    bound: { max_buffer: number; timeout_ms: number; env?: NodeJS.ProcessEnv },
  ) => runGit(source, args, undefined, true, bound);
}

export function loggedFields(
  output: string,
  count: number,
): { fields: string[]; names: string[] }[] {
  const tokens = output.split('\0'),
    records: { fields: string[]; names: string[] }[] = [];
  for (let at = 0; at + count < tokens.length;) {
    const fields = tokens.slice(at + 1, at + 1 + count),
      names: string[] = [];
    for (at += 1 + count; at < tokens.length && tokens[at] !== ''; at++)
      names.push(names.length ? tokens[at]! : tokens[at]!.slice(1));
    records.push({ fields, names });
  }
  return records;
}

export function numstatFiles(
  output: Buffer,
): { path: string; additions: number | null; deletions: number | null }[] {
  const tokens = output.toString().split('\0');
  const files: ReturnType<typeof numstatFiles> = [];
  for (let i = 0; i < tokens.length; i++) {
    const [additions, deletions, ...rest] = tokens[i]!.split('\t');
    if (deletions === undefined) continue;
    const name = rest.join('\t');
    const filePath = name ? name : tokens[(i += 2)]!;
    files.push({
      path: filePath,
      additions: additions === '-' ? null : Number(additions),
      deletions: deletions === '-' ? null : Number(deletions),
    });
  }
  return files;
}

export async function changedSinceBase(
  run: (args: string[]) => Promise<GitResult>,
  base: string,
  excludes: string[],
): Promise<string[]> {
  const untracked = ['ls-files', '--others', '--exclude-standard', '--full-name', '-z'];
  const results = await Promise.all([
    run(['diff', '--name-only', '--no-renames', '-z', base, '--']),
    run([...excludes, ...untracked]),
  ]);
  for (const result of results)
    if (result.exit_code !== 0)
      throw new DomainError('workspace_read_failed', result.error ?? result.stderr.toString());
  return results.flatMap((result) => result.stdout.toString().split('\0').filter(Boolean));
}

export function remoteOf(root: string): Promise<Remote> {
  let found = remotes.get(root);
  if (!found) {
    found = runGit(root, ['remote', 'get-url', 'origin'], undefined, true).then((result) =>
      result.exit_code === 0 ? parseRemote(result.stdout.toString().trim()) : null,
    );
    remotes.set(root, found);
  }
  return found;
}

function parseRemote(url: string): Remote {
  const match =
    /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(url) ??
    /^(?:[^@/]+@)?([^/:]+):(?!\/)(.+)$/.exec(url);
  if (!match) return null;
  const parts = match[2]!
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
    .split('/')
    .filter(Boolean);
  if (parts.length < 2) return null;
  return { host: match[1]!, owner: parts.slice(0, -1).join('/'), name: parts.at(-1)! };
}
