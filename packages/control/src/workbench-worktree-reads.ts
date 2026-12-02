import { folderWork, type CommitRange } from './folder-changes.js';
import { sessionRangeAsync } from './landing-diff.js';
import { constants, realpathSync } from 'node:fs';
import { lstat, mkdtemp, open, readlink, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DomainError,
  requireThat,
  type Approval,
  type Principal,
  type Project,
  type Session,
  type Workspace,
} from '@pantheon/domain';
import type { ProjectHead, SessionDiff, WorkbenchSession } from '@pantheon/protocol';
import { projectAccess, type ControlContext } from './context.js';
import { globalExcludes } from './checkpoint.js';
import { numstatFiles, PATCH_BOUND, sourceGit, TIME_BOUND } from './source-git.js';
import { nulList, runGit, type GitResult } from './git.js';
import { workspaceReadAccess } from './workspace.js';
import { sessionActivity } from './workbench-session-common.js';

export const UNTRACKED = ['ls-files', '--others', '--exclude-standard', '-z'];
const trackedDiff = (base: string, ...extra: string[]) => [
  'diff',
  ...extra,
  '--find-renames',
  base,
  '--',
];
/** Untracked files a diff reads with Git, and the time it spends on them; later files come without lines. */
const UNTRACKED_DIFF_BOUND = 200,
  UNTRACKED_DIFF_TIME = 3 * TIME_BOUND;

/** Untracked files whose lines a listing reads; files past it count without lines. */
const UNTRACKED_LINES_BOUND = 2000;

/** Lines of a text as Git counts them: a last line without a newline still counts. */
const textLines = (text: string) => text.split('\n').length - (text.endsWith('\n') ? 1 : 0);

/** Lines of an untracked file as Git counts them; a file with a NUL byte is binary and has none. */
async function readUntrackedLines(file: string): Promise<number> {
  const stat = await lstat(file);
  // Git diffs a symbolic link as the text of its target.
  if (stat.isSymbolicLink()) return textLines(await readlink(file));
  if (!stat.isFile()) return 0;
  // Non-blocking, so a path replaced by a named pipe since lstat opens at once; fstat then refuses it.
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
    chunk = Buffer.alloc(64 * 1024);
  try {
    if (!(await handle.stat()).isFile()) return 0;
    let lines = 0,
      last = 0x0a,
      read: number;
    while ((read = (await handle.read(chunk, 0, chunk.length, null)).bytesRead) > 0) {
      const bytes = chunk.subarray(0, read);
      if (bytes.includes(0)) return 0;
      for (let at = bytes.indexOf(0x0a); at !== -1; at = bytes.indexOf(0x0a, at + 1)) lines++;
      last = bytes[read - 1]!;
    }
    return last === 0x0a ? lines : lines + 1;
  } finally {
    await handle.close();
  }
}

/** Changed files and lines of the directory against the base commit, null when it cannot be read. */
export async function prefetchedChanges(
  directory: string,
  base: string,
  owned?: { paths: string[]; ranges: CommitRange[] },
): Promise<{ changes: WorkbenchSession['changes'] }> {
  const literal = owned ? ['--literal-pathspecs'] : [];
  const paths = owned?.paths ?? [];
  const readWorking = !owned || paths.length > 0;
  const numstat = ['diff', '--numstat', '-z', '--find-renames'];
  const run = (args: string[]) => runGit(directory, args, undefined, true);
  const [working, untracked, ...committed] = await Promise.all([
    readWorking ? run([...literal, ...numstat, base, '--', ...paths]) : undefined,
    readWorking
      ? run([
          ...(await globalExcludes()),
          ...literal,
          ...UNTRACKED,
          ...(owned ? ['--', ...paths] : []),
        ])
      : undefined,
    ...(owned?.ranges ?? []).map(({ from_sha, to_sha }) =>
      run([...numstat, from_sha, to_sha, '--']),
    ),
  ]);
  if ([working, untracked, ...committed].some((read) => read && read.exit_code !== 0))
    return { changes: null };
  const tracked = [...committed, working].flatMap((read) =>
    read ? numstatFiles(read.stdout) : [],
  );
  const untrackedFiles = untracked ? nulList(untracked.stdout) : [];
  let untrackedAdditions = 0;
  try {
    for (const file of untrackedFiles.slice(0, UNTRACKED_LINES_BOUND))
      untrackedAdditions += await readUntrackedLines(path.join(directory, file));
  } catch {
    // The session removed or replaced a file while it was read.
    return { changes: null };
  }
  const changedPaths = [...new Set([...tracked.map((file) => file.path), ...untrackedFiles])];
  return {
    changes: {
      files: changedPaths.length,
      additions: tracked.reduce((sum, file) => sum + (file.additions ?? 0), untrackedAdditions),
      deletions: tracked.reduce((sum, file) => sum + (file.deletions ?? 0), 0),
    },
  };
}

const BRANCH_STATUS = ['status', '--porcelain=v2', '--branch', '-z'];

/**
 * A session worktree's status arguments: the user's global excludes apply, as they do to the add
 * that commits its files, and no repository setting hides untracked files.
 */
export const worktreeStatusArgs = async (allFiles = false) => [
  ...(await globalExcludes()),
  ...BRANCH_STATUS,
  ...(allFiles ? ['--untracked-files=all', '--no-renames'] : ['--untracked-files=normal']),
];

export function branchStatus(result: GitResult) {
  const dirtyPaths: string[] = [];
  if (result.exit_code !== 0) return null;
  const records = result.stdout.toString().split('\0');
  let branch: string | null = null,
    head = '',
    uncommitted = 0,
    unmerged = 0,
    ahead_upstream: number | undefined;
  for (let index = 0; index < records.length; index++) {
    const record = records[index]!;
    if (record.startsWith('# branch.head ')) {
      const name = record.slice('# branch.head '.length);
      branch = name === '(detached)' ? null : name;
    } else if (record.startsWith('# branch.oid ')) head = record.slice('# branch.oid '.length);
    else if (record.startsWith('# branch.ab ')) ahead_upstream = Number(record.split(' ')[2]);
    else if (record && !record.startsWith('# ')) {
      uncommitted++;
      if (record.startsWith('u ')) unmerged++;
      // Porcelain v2 prefixes ordinary, rename and unmerged paths with different numbers of fields.
      const fields = { '1': 8, '2': 9, u: 10 }[record[0]!] ?? 1;
      dirtyPaths.push(record.split(' ').slice(fields).join(' '));
      if (record.startsWith('2 ')) dirtyPaths.push(records[++index]!);
    }
  }
  return {
    branch,
    head,
    uncommitted,
    unmerged,
    dirtyPaths,
    ...(ahead_upstream !== undefined ? { ahead_upstream } : {}),
  };
}

export type SessionGitFacts = Pick<WorkbenchSession, 'branch' | 'ahead' | 'behind'> & {
  clean: boolean;
  head: string;
  unmerged: boolean;
};

export function sessionGitFacts(status: GitResult, distance?: GitResult): SessionGitFacts | null {
  const current = branchStatus(status);
  if (!current) return null;
  const [ahead, behind] = distance?.stdout.toString().trim().split(/\s+/).map(Number) ?? [];
  return {
    branch: current.branch,
    head: current.head,
    clean: current.uncommitted === 0,
    unmerged: current.unmerged > 0,
    ...(distance?.exit_code === 0 ? { ahead: ahead!, behind: behind! } : {}),
  };
}

const WORKTREE_READ_MS = 2000;

/** A `git status` run; at is when it finished once done, and WORKTREE_READ_MS counts from it. */
interface StatusRead {
  directory: string;
  started: number;
  at: number;
  done?: true;
  result: Promise<GitResult>;
}

const STATUS_READS = 256;

/** The display reads' `git status` runs, by real directory and arguments. */
const statusReads = new Map<string, StatusRead>();

/** The real directories each workspace's status was read in, so forgetting it drops their reads. */
const workspaceStatusDirectories = new Map<string, Set<string>>();

function realDirectory(directory: string): string {
  try {
    return realpathSync(directory);
  } catch {
    return directory;
  }
}

/**
 * `git status` with args in directory, shared with a run that started at since or later and is in
 * flight or succeeded under WORKTREE_READ_MS ago; otherwise starts a run later reads share.
 */
export function readStatus(
  directory: string,
  args: string[],
  workspaceId?: string,
  since = -Infinity,
): Promise<GitResult> {
  const real = realDirectory(directory),
    key = `${real}\0${args.join('\0')}`,
    known = statusReads.get(key);
  if (workspaceId) {
    const directories = workspaceStatusDirectories.get(workspaceId) ?? new Set();
    workspaceStatusDirectories.set(workspaceId, directories.add(real));
  }
  if (known && known.started >= since && (!known.done || Date.now() - known.at < WORKTREE_READ_MS))
    return known.result;
  const read: StatusRead = {
    directory: real,
    started: Date.now(),
    at: Date.now(),
    result: runGit(directory, args, undefined, true),
  };
  const settle = (ok: boolean) => {
    if (statusReads.get(key) !== read) return;
    if (!ok) statusReads.delete(key);
    else Object.assign(read, { at: Date.now(), done: true });
  };
  read.result.then(
    (result) => settle(result.exit_code === 0),
    () => settle(false),
  );
  statusReads.delete(key);
  statusReads.set(key, read);
  if (statusReads.size > STATUS_READS) statusReads.delete(statusReads.keys().next().value!);
  return read.result;
}

/** Drops the status reads of directory, after Pantheon wrote in it. */
export function forgetStatusReads(directory: string): void {
  const real = realDirectory(directory);
  for (const [key, read] of statusReads) if (read.directory === real) statusReads.delete(key);
}

export interface WorktreeRead {
  /** When the entry was made, or its prefetch last read Git; WORKTREE_READ_MS counts from it. */
  at: number;
  activity: number;
  changes?: WorkbenchSession['changes'];
  facts?: SessionGitFacts | null;
  head?: string | null;
  /** The asynchronous read of the entry's missing fields, shared by concurrent prefetches. */
  prefetch?: Promise<void>;
  /** Set while prefetch runs; the entry is not replaced until it ends. */
  reading?: true;
  /** The reads of the entry this one replaced; a list from the cache shows them until this one has its own. */
  last?: KnownReads;
  /** Set when the entry replaced one of the same activity that aged out; a prefetch's answer does not wait for it. */
  aged?: true;
}

type KnownReads = Pick<WorktreeRead, 'changes' | 'facts' | 'head'>;

/** The entry's reads, each one it lacks taken from the entry it replaced. */
export function knownReads(read: WorktreeRead): KnownReads {
  const { changes, facts, head, last } = read;
  return {
    changes: changes !== undefined ? changes : last?.changes,
    facts: facts !== undefined ? facts : last?.facts,
    head: head !== undefined ? head : last?.head,
  };
}

/** Whether the entry read a field the entry it replaced did not show. */
export const readsMoved = (read: WorktreeRead) =>
  (['changes', 'facts', 'head'] as const).some(
    (key) =>
      read[key] !== undefined && JSON.stringify(read[key]) !== JSON.stringify(read.last?.[key]),
  );

/**
 * The session list's Git reads of each workspace, by workspace id and session id: sessions in one
 * project folder share its workspace but not their activity or base.
 */
const worktreeReads = new Map<string, Map<string, WorktreeRead>>();

/** Drops the workspace's listed Git reads and diff after something other than session activity moved its worktree. */
export function forgetWorktreeReads(workspaceId: string): void {
  worktreeReads.delete(workspaceId);
  sessionDiffs.delete(workspaceId);
  for (const directory of workspaceStatusDirectories.get(workspaceId) ?? [])
    forgetStatusReads(directory);
  workspaceStatusDirectories.delete(workspaceId);
}

/** The session's listed Git reads of the workspace, empty after its last activity moved or the reads aged out. */
export function worktreeRead(
  workspaceId: string,
  sessionId: string,
  activity: number,
): WorktreeRead {
  const now = Date.now(),
    sessions = worktreeReads.get(workspaceId) ?? new Map<string, WorktreeRead>(),
    cached = sessions.get(sessionId);
  if (
    cached &&
    cached.activity === activity &&
    (cached.reading || now - cached.at < WORKTREE_READ_MS)
  )
    return cached;
  const read = {
    at: now,
    activity,
    ...(cached ? { last: knownReads(cached) } : {}),
    ...(cached?.activity === activity ? { aged: true as const } : {}),
  };
  worktreeReads.set(workspaceId, sessions.set(sessionId, read));
  return read;
}

const PREFETCH_WORKSPACES = 8;
let prefetching = 0;
const prefetchQueue: (() => void)[] = [];

/** Runs read once fewer than PREFETCH_WORKSPACES workspace prefetches run, across all projects. */
export async function prefetchSlot(read: () => Promise<void>): Promise<void> {
  if (prefetching < PREFETCH_WORKSPACES) prefetching++;
  else await new Promise<void>((resolve) => prefetchQueue.push(resolve));
  try {
    await read();
  } finally {
    // A queued prefetch takes over the slot.
    const next = prefetchQueue.shift();
    if (next) next();
    else prefetching--;
  }
}

/** The change a merged session fast-forwarded into its source, read there after its worktree is removed. */
async function mergedSessionDiff(
  ctx: ControlContext,
  principal: Principal,
  session: Session,
  workspace: Workspace,
): Promise<SessionDiff> {
  const git = sourceGit(ctx, principal, session.project_id, workspace.source!);
  const failed = (): never => {
    throw new DomainError(
      'workspace_read_failed',
      'Merged session diff failed or exceeded its time bound',
    );
  };
  const range = await sessionRangeAsync(ctx, session);
  const key = `${session.id}:${range.from_sha}:${range.to_sha}`,
    cached = mergedDiffs.get(key);
  if (cached) return cached;
  const read = readMergedDiff(
    git,
    failed,
    session,
    range.from_sha,
    range.to_sha,
    range.segments,
  ).catch((error: unknown) => {
    if (mergedDiffs.get(key) === read) mergedDiffs.delete(key);
    throw error;
  });
  mergedDiffs.set(key, read);
  if (mergedDiffs.size > MERGED_DIFFS) mergedDiffs.delete(mergedDiffs.keys().next().value!);
  return read;
}

const MERGED_DIFFS = 64;

/** Merged session diffs by session id and merged range, oldest first; a merged range never moves. */
const mergedDiffs = new Map<string, Promise<SessionDiff>>();

async function readMergedDiff(
  git: ReturnType<typeof sourceGit>,
  failed: () => never,
  session: Session,
  from: string,
  to: string,
  segments?: CommitRange[],
): Promise<SessionDiff> {
  if (segments) {
    const parts = await Promise.all(
      segments.map((r) => readMergedDiff(git, failed, session, r.from_sha, r.to_sha)),
    );
    return { session_id: session.id, base_sha: from, head_sha: to, ...combineDiffs(parts) };
  }
  const range = ['--find-renames', from, to, '--'];
  const numstat = await git(['diff', '--numstat', '-z', ...range], {
    max_buffer: 4 * PATCH_BOUND,
    timeout_ms: TIME_BOUND,
  });
  if (numstat.exit_code !== 0) failed();
  const patch = await git(['diff', ...range], { max_buffer: PATCH_BOUND, timeout_ms: TIME_BOUND });
  const truncated =
    patch.exit_code !== 0 && /ERR_CHILD_PROCESS_STDIO_MAXBUFFER/.test(patch.error ?? '');
  if (patch.exit_code !== 0 && !truncated) failed();
  return {
    session_id: session.id,
    base_sha: from,
    head_sha: to,
    files: numstatFiles(numstat.stdout).map((file) => ({ ...file, untracked: false })),
    patch: truncated ? null : patch.stdout.toString(),
    truncated,
  };
}

/**
 * The worktree's committed, uncommitted and untracked changes against its base commit. A session
 * without a workspace reads the project's first folder.
 */
export async function readSessionDiff(
  ctx: ControlContext,
  principal: Principal,
  sessionId: string,
): Promise<SessionDiff> {
  const session = ctx.store.must<Session>('sessions', sessionId);
  const workspace = session.workspace_id
    ? ctx.store.must<Workspace>('workspaces', session.workspace_id)
    : undefined;
  if (workspace && session.outcome === 'merged')
    return mergedSessionDiff(ctx, principal, session, workspace);
  // A folder session's diff, like one without a workspace, is the uncommitted work in the checkout.
  const inPlace = workspace?.kind !== 'linked_worktree';
  const run =
    workspace?.kind === 'linked_worktree'
      ? workspaceReadAccess(ctx, principal, workspace).git
      : sourceGit(
          ctx,
          principal,
          session.project_id,
          workspace?.path ?? ctx.store.must<Project>('projects', session.project_id).roots[0]!,
        );
  if (!run)
    throw new DomainError(
      'workspace_unavailable',
      'Workspace directory is missing or not a Git repository',
    );
  const failed = (): never => {
    throw new DomainError(
      'workspace_read_failed',
      'Session diff failed or exceeded its time bound',
    );
  };
  // A session the user opened in the folder counts from the HEAD it opened on, so commits stay in it.
  const folderBase = session.in_place?.base_sha,
    base = inPlace ? (folderBase ?? 'HEAD') : workspace?.base_sha;
  if (!base) throw new DomainError('diff_base_missing', 'Worktree has no base commit');
  if (session.in_place && workspace && folderBase) {
    const range = await sessionRangeAsync(ctx, session);
    const work = folderWork(ctx, session.id);
    const committed = await readMergedDiff(
      run,
      failed,
      session,
      range.from_sha,
      range.to_sha,
      range.segments,
    );
    const dirty = await worktreeDiff(run, failed, 'HEAD', [...work.paths.keys()]);
    return {
      session_id: session.id,
      base_sha: range.from_sha,
      head_sha: dirty.head,
      ...combineDiffs([committed, dirty]),
    };
  }
  const approvals = ctx.store
    .list<Approval>('approvals')
    .filter((approval) => approval.session_id === session.id);
  const key = workspace?.kind === 'linked_worktree' ? workspace.id : session.id,
    activity = sessionActivity(ctx, session.project_id, approvals).get(session.id)?.at ?? 0,
    cached = sessionDiffs.get(key);
  if (
    cached &&
    cached.activity === activity &&
    (cached.reading || Date.now() - cached.at < WORKTREE_READ_MS)
  )
    return cached.diff;
  const read: SessionDiffRead = {
    at: Date.now(),
    activity,
    reading: true,
    diff: worktreeDiff(run, failed, base).then(
      ({ head, ...diff }) => {
        read.at = Date.now();
        delete read.reading;
        return {
          session_id: session.id,
          base_sha: inPlace ? (folderBase ?? head) : base,
          head_sha: head,
          ...diff,
        };
      },
      (error: unknown) => {
        if (sessionDiffs.get(key) === read) sessionDiffs.delete(key);
        throw error;
      },
    ),
  };
  sessionDiffs.set(key, read);
  return read.diff;
}

interface SessionDiffRead {
  /** When the read started, then when it ended; WORKTREE_READ_MS counts from it. */
  at: number;
  activity: number;
  /** Set while the read runs; concurrent requests share it. */
  reading?: true;
  diff: Promise<SessionDiff>;
}

/** Session diffs by workspace id, read again after the session's last activity moved or they aged out. */
const sessionDiffs = new Map<string, SessionDiffRead>();

function combineDiffs(parts: Pick<SessionDiff, 'files' | 'patch' | 'truncated'>[]) {
  const files = new Map<string, SessionDiff['files'][number]>();
  let patch = '',
    truncated = false;
  for (const part of parts) {
    for (const file of part.files) {
      const prev = files.get(file.path);
      files.set(
        file.path,
        prev
          ? {
              ...file,
              additions:
                prev.additions === null || file.additions === null
                  ? null
                  : prev.additions + file.additions,
              deletions:
                prev.deletions === null || file.deletions === null
                  ? null
                  : prev.deletions + file.deletions,
            }
          : file,
      );
    }
    truncated ||=
      part.truncated ||
      Buffer.byteLength(patch) + Buffer.byteLength(part.patch ?? '') > PATCH_BOUND;
    if (!truncated) patch += part.patch ?? '';
  }
  return { files: [...files.values()], patch: truncated ? null : patch, truncated };
}

/** The worktree's head and its changes against the base commit. */
async function worktreeDiff(
  run: (
    args: string[],
    bound: { max_buffer: number; timeout_ms: number; env?: NodeJS.ProcessEnv },
  ) => Promise<GitResult>,
  failed: () => never,
  base: string,
  paths?: string[],
): Promise<Pick<SessionDiff, 'files' | 'patch' | 'truncated'> & { head: string }> {
  const literal = paths ? ['--literal-pathspecs'] : [];
  const bound = { max_buffer: 4 * PATCH_BOUND, timeout_ms: TIME_BOUND },
    excludes = await globalExcludes();
  if (paths?.length === 0) {
    const head = await run(['rev-parse', 'HEAD'], { max_buffer: 4096, timeout_ms: TIME_BOUND });
    if (head.exit_code !== 0) failed();
    return { head: head.stdout.toString().trim(), files: [], patch: '', truncated: false };
  }
  const [head, numstat, untracked] = await Promise.all([
    run(['rev-parse', 'HEAD'], { max_buffer: 4096, timeout_ms: TIME_BOUND }),
    run([...literal, ...trackedDiff(base, '--numstat', '-z'), ...(paths ?? [])], bound),
    run([...excludes, ...literal, ...UNTRACKED, ...(paths ? ['--', ...paths] : [])], bound),
  ]);
  if (head.exit_code !== 0 || numstat.exit_code !== 0 || untracked.exit_code !== 0) failed();
  const files: SessionDiff['files'] = numstatFiles(numstat.stdout).map((file) => ({
    ...file,
    untracked: false,
  }));
  let patch = '',
    truncated = false;
  // Appends a patch within the remaining bound; false when the command failed.
  const append = async (diff: (max_buffer: number) => Promise<GitResult | undefined>) => {
    const remaining = PATCH_BOUND - Buffer.byteLength(patch);
    if (truncated || remaining <= 0) return (truncated = true);
    const result = await diff(remaining);
    // A diff without a result ran out of time.
    if (!result) truncated = true;
    else if (result.exit_code === 0) patch += result.stdout.toString();
    else if (/ERR_CHILD_PROCESS_STDIO_MAXBUFFER/.test(result.error ?? '')) truncated = true;
    else return false;
    return true;
  };
  if (
    !(await append((max_buffer) =>
      run([...literal, ...trackedDiff(base), ...(paths ?? [])], {
        max_buffer,
        timeout_ms: TIME_BOUND,
      }),
    ))
  )
    failed();
  const listed = nulList(untracked.stdout),
    bounded = listed.slice(0, UNTRACKED_DIFF_BOUND);
  // Past the file bound the lines of later untracked files stay unknown.
  if (listed.length > bounded.length) truncated = true;
  let stats: Map<string, ReturnType<typeof numstatFiles>[number]> | undefined;
  if (bounded.length) {
    // An index holding only the untracked files, as intent to add, diffs them all as new files in one run.
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'pantheon-untracked-')),
      pathspecs = path.join(scratch, 'paths'),
      env = { GIT_INDEX_FILE: path.join(scratch, 'index') },
      deadline = Date.now() + UNTRACKED_DIFF_TIME;
    // Undefined when the run did not end by the deadline.
    const indexed = async (args: string[], max_buffer: number) => {
      if (Date.now() >= deadline) return undefined;
      const result = await run(args, { max_buffer, timeout_ms: deadline - Date.now(), env });
      return result.exit_code === null && Date.now() >= deadline ? undefined : result;
    };
    try {
      await writeFile(pathspecs, bounded.join('\0'));
      const added = await indexed(
        [
          '--literal-pathspecs',
          'add',
          '--intent-to-add',
          `--pathspec-from-file=${pathspecs}`,
          '--pathspec-file-nul',
        ],
        bound.max_buffer,
      );
      const counted =
        added?.exit_code === 0
          ? await indexed(['diff', '--numstat', '-z', '--'], bound.max_buffer)
          : added;
      if (counted && counted.exit_code !== 0) failed();
      if (!counted) truncated = true;
      else {
        stats = new Map(numstatFiles(counted.stdout).map((file) => [file.path, file] as const));
        if (!(await append((max_buffer) => indexed(['diff', '--'], max_buffer)))) failed();
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  for (const [index, file] of listed.entries()) {
    if (!stats || index >= bounded.length) {
      files.push({ path: file, additions: null, deletions: null, untracked: true });
      continue;
    }
    const stat = stats.get(file);
    files.push({
      path: file,
      additions: stat ? stat.additions : 0,
      deletions: stat ? stat.deletions : 0,
      untracked: true,
    });
  }
  return { head: head.stdout.toString().trim(), files, patch: truncated ? null : patch, truncated };
}

export const HEAD_COMMIT = ['rev-parse', '--verify', 'HEAD^{commit}'],
  SOURCE_STATUS = [...BRANCH_STATUS, '--untracked-files=no'];

export const headOf = (head: GitResult) =>
  head.exit_code === 0 ? head.stdout.toString().trim() : null;

/** The branch and commit checked out in the project's first folder. */
export async function projectHead(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
): Promise<ProjectHead> {
  projectAccess(ctx, p, projectId, 'project.read');
  const root = ctx.store.must<Project>('projects', projectId).roots[0]!;
  const [status, head] = await Promise.all([
    readStatus(root, BRANCH_STATUS).then(branchStatus),
    runGit(root, ['log', '-1', '--format=%H%x00%s%x00%ct'], undefined, true),
  ]);
  requireThat(
    status && head.exit_code === 0,
    'workspace_read_failed',
    'Project HEAD could not be read',
  );
  const [sha, subject, committedAt] = head.stdout.toString().trimEnd().split('\0');
  return {
    branch: status.branch,
    sha: sha!,
    subject: subject ?? '',
    committed_at: Number(committedAt) * 1000,
    ...(status.ahead_upstream !== undefined ? { ahead_upstream: status.ahead_upstream } : {}),
    uncommitted: status.uncommitted,
  };
}
