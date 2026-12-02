import {
  commitFolderWork,
  folderDirtyPaths,
  folderWork,
  reachableFolderRanges,
  observeFolder,
  sharedFolderPaths,
  type CommitRange,
} from './folder-changes.js';
import { sessionRangeAsync } from './landing-diff.js';
import { listLandedCommits, recordSessionLanding } from './project-landings.js';
import { latestEvent } from './needs-you.js';
import { workflowPolicy } from './workflow-policy.js';
import { onDevice } from './remote-workspace.js';
import { githubReference } from './github.js';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { lstat, mkdtemp, open, readlink, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  credentialRole,
  DomainError,
  hash,
  id,
  requireThat,
  NATIVE_ENV_ALLOWLIST,
  type Approval,
  type ChangeStory,
  type EffortLevel,
  type Event,
  type Principal,
  type Project,
  type RuntimeModel,
  type ProjectBaseline,
  type Landing,
  type LandingItem,
  type HarnessAdapter,
  type Review,
  type AgentEvent,
  type Session,
  type SessionComment,
  type SessionHandle,
  type SessionSpec,
  type SessionTurn,
  type TurnAttachment,
  type Visual,
  type Workspace,
} from '@pantheon/domain';
import {
  inputSchemas,
  PROTOCOL_VERSION,
  type Command,
  type SessionCreatePreview,
  type AttachmentMeta,
  type ProjectGateRun,
  type ProjectGatesHistory,
  type ProjectHead,
  type ProjectTimeline,
  type SessionActivity as ProtocolSessionActivity,
  type SessionDiff,
  type SessionGateRun,
  type SessionGateRunResult,
  type SessionGates,
  type SessionPreflight,
  type SessionGatesHistory,
  type WorkbenchSession,
} from '@pantheon/protocol';
import {
  gitFolderAsync,
  inside,
  insert,
  projectAccess,
  resolvedPath,
  revision,
  sessionMcp,
  sessionAdapter,
  userOnly,
  usesPantheonTools,
  type ControlContext,
  type Handler,
  type Handlers,
} from './context.js';
import { admitWriterChoice } from './admission.js';
import {
  CHECKPOINTS,
  checkpointRef,
  forkCheckpoint,
  gitWorkspace,
  globalExcludes,
  restorableTurns,
} from './checkpoint.js';
import { buildHandoff } from './handoff.js';
import { sessionEnded } from './baseline.js';
import {
  checkedSource,
  git,
  numstatFiles,
  PATCH_BOUND,
  sourceGit,
  TIME_BOUND,
  userGit,
} from './source-git.js';
import { runGit, type GitResult } from './git.js';
import { mergePreview } from './merge-preview.js';
import {
  overlaps,
  afterSourceLandings,
  AGENT_CONFIGURATION,
  changedGateFiles,
  checkGates,
  droppedTests,
  gateArgv,
  gitOperationInProgress,
  gateCommands,
  gateFailed,
  landWorkspace,
  recordGateBaseline,
  sessionGateResults,
  type LandingOwner,
  type LandingProgress,
} from './landing.js';
import { inheritedEnvAllowlist, managedSessionSpec, sessionExtensions } from './native-session.js';
import { runTimes, sessionRun } from './run-state.js';
import { sessionTasks } from './session-tasks.js';
import { projectSetupSkill } from './project-setup-skill.js';
import { worktreeSandbox } from './protection.js';
import { ownWorkspaceOnly } from './workspace-files.js';
import { failWorkbenchTurns, workspaceReady } from './provisioning.js';
import {
  mergesPreparing,
  nativeTurnActive,
  personalAgentFolder,
  queuedTurn,
  releaseIdleConversation,
  stopTurn,
  unsnooze,
} from './session.js';
import { requireNoBlockingReview } from './review.js';
import { notifySession } from './session-wake.js';
import { backendProfile, homeRuntime, readUserConfig, sessionDefaults } from './user-config.js';
import {
  cancelProvisioning,
  registerInPlaceWorkspace,
  registerWorkspace,
  workspaceReadAccess,
} from './workspace.js';
import { writerTempDirectory } from './workspace-removal.js';
import { assignResident, residentInstructionBlock, setResidentInstructions } from './resident.js';
import { saveRoutine } from './routines.js';
import { conductorInstructions } from './conductor.js';

// One turn runs at most six hours; adapters time it with setTimeout, which fires at once above 2^31 - 1 ms.
export const WORKBENCH_TURN_MS = 6 * 60 * 60 * 1000;

export function workbenchSessionSpec(ctx: ControlContext, session: Session): SessionSpec {
  const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id!),
    project = ctx.store.must<Project>('projects', session.project_id);
  const temporary = writerTempDirectory(workspace.id);
  if (ctx.protectionPaths) mkdirSync(temporary, { recursive: true, mode: 0o700 });
  const sandbox = ctx.protectionPaths
    ? worktreeSandbox({
        ...ctx.protectionPaths,
        sourceRepo: workspace.source!,
        workspacePath: workspace.path,
        worktreeId: path.basename(workspace.path),
        tempDir: temporary,
        // A folder session works in the source checkout, which the source rules below already cover.
        otherWorkspaces: ctx.store
          .list<Workspace>('workspaces')
          .filter((other) => other.id !== workspace.id && other.kind !== 'in_place')
          .map((other) => other.path),
      })
    : undefined;
  const pantheonTools = usesPantheonTools(ctx, session);
  // A conductor runs as the session the user opens, with the Pantheon server added.
  const userSession = !pantheonTools || !!session.conductor;
  const pantheonMcp = pantheonTools ? sessionMcp(ctx, session, credentialRole(session)) : undefined;
  const adapter = sessionAdapter(ctx, session);
  const questionTool = adapter?.questionTool;
  // The runtime names a conversation the user opened, whose first turn has no origin.
  const autoTitle =
    adapter?.generatesTitles === true &&
    session.native_title === undefined &&
    ctx.store.list<SessionTurn>('session_turns').find((turn) => turn.session_id === session.id)
      ?.origin === undefined;
  const saved = project.extension_overrides?.[session.runtime];
  return managedSessionSpec(ctx, {
    ...(autoTitle ? { auto_title: true } : {}),
    platform_session_id: session.id,
    project_id: project.id,
    runtime: session.runtime,
    model: session.requested_model,
    effort: session.requested_effort,
    profile_version: session.profile_version,
    account_ref: session.account_ref,
    role: 'writer',
    ...(userSession ? { user_session: true as const } : {}),
    control_instructions: [
      // A session the user opened runs as the bare runtime would, without Pantheon's instructions.
      ...(pantheonTools
        ? [
            `You are working for the user in the git worktree at ${workspace.path}. When your changes are complete, commit them there with git. Do not write files outside this worktree.`,
          ]
        : []),
      ...(questionTool && pantheonTools && !session.conductor
        ? [
            `When the user must decide or answer something, ask with the ${questionTool} tool instead of asking in plain text. Give 2 to 4 short options with the one you recommend first; the user can also type an answer of their own.`,
          ]
        : []),
      ...(pantheonMcp && session.conductor ? [conductorInstructions(ctx, project.id)] : []),
      ...residentInstructionBlock(project, session),
    ].join('\n\n'),
    workspace: { id: workspace.id, path: workspace.path },
    ...(sandbox
      ? {
          env: { TMPDIR: temporary },
          sandbox: {
            writable_roots: sandbox.writable_roots,
            protected_entries: sandbox.protected_entries.map(({ path, deny }) => ({ path, deny })),
          },
        }
      : {}),
    cwd: workspace.path,
    env_allowlist: userSession ? inheritedEnvAllowlist(project) : NATIVE_ENV_ALLOWLIST,
    skills: [],
    mcp_servers: [],
    pantheon_mcp: pantheonMcp,
    extensions: sessionExtensions(session, saved, userSession),
    device_id: session.device_id ?? 'local',
    budget: { max_turns: 1, wall_time_ms: ctx.turnWallTimeMs ?? WORKBENCH_TURN_MS },
    permission_mode: session.permission_mode ?? 'ask',
    ...(session.fast ? { fast: true as const } : {}),
    ...(session.ultracode ? { ultracode: true as const } : {}),
    ...(session.allowed_rules ? { allowed_rules: session.allowed_rules } : {}),
  });
}

const ATTACHMENT_META = 'meta.json';

/** Uploads sit beside the artifacts directory, in the daemon's data directory. */
function attachmentsDirectory(ctx: ControlContext, projectId: string): string {
  return path.join(path.dirname(ctx.files.directory), 'attachments', projectId);
}

/** Stores an upload as attachments/<project>/<id>/<name>, with its mime in meta.json beside it. */
export function addAttachment(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
  name: string,
  mime: string,
  bytes: Uint8Array,
): AttachmentMeta {
  requireThat(p.role === 'user', 'permission_denied', 'Only user can attach a file');
  projectAccess(ctx, p, projectId, 'project.read');
  ctx.store.must<Project>('projects', projectId);
  const base = path.basename(name).replace(/[/\0]/g, '');
  // meta.json holds the mime, in any case on a case-insensitive disk, and . or .. would name a directory.
  const fileName =
    ['', '.', '..'].includes(base) || base.toLowerCase() === ATTACHMENT_META ? 'file' : base;
  const attachmentId = id(),
    directory = path.join(attachmentsDirectory(ctx, projectId), attachmentId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(directory, ATTACHMENT_META), JSON.stringify({ mime }), { mode: 0o600 });
  writeFileSync(path.join(directory, fileName), bytes, { mode: 0o600 });
  return { id: attachmentId, name: fileName, mime, size: bytes.byteLength };
}

/** The session a reference names, refused when it belongs to another project. */
function referencedSession(ctx: ControlContext, projectId: string, sessionId: string): Session {
  const referenced = ctx.store.must<Session>('sessions', sessionId);
  requireThat(
    referenced.project_id === projectId,
    'invalid_input',
    'Referenced session belongs to another project',
  );
  return referenced;
}

/**
 * The attachments and skills a new turn carries. Attachments are copied into the session's
 * temporary directory: its sandbox denies reads of the data directory, and the temporary
 * directory is one the session can read, a writable root when it has a workspace.
 */
export function turnExtras(
  ctx: ControlContext,
  session: Session,
  input: { attachments?: string[]; skills?: SessionTurn['skills']; refs?: SessionTurn['refs'] },
): Pick<SessionTurn, 'attachments' | 'skills' | 'refs' | 'reference_context'> {
  const summaries = input.refs?.map((ref) => {
    if (ref.kind !== 'session') return githubReference(ctx, session.project_id, ref);
    const referenced = referencedSession(ctx, session.project_id, ref.id);
    const summary = buildHandoff(ctx, referenced).split('\n\n').slice(1).join('\n\n');
    return `[Pantheon] Referenced session ${referenced.id}:\n${summary}`;
  });
  const skills = {
    ...(input.skills?.length ? { skills: input.skills } : {}),
    ...(summaries?.length ? { refs: input.refs, reference_context: summaries.join('\n\n') } : {}),
  };
  if (!input.attachments?.length) return skills;
  const found = input.attachments.map((attachmentId) => {
    const directory = path.join(attachmentsDirectory(ctx, session.project_id), attachmentId);
    // Ids are generated UUIDs; any other id could name a directory outside this project.
    const names =
      /^[A-Za-z0-9-]+$/.test(attachmentId) && existsSync(directory)
        ? readdirSync(directory).filter((name) => name !== ATTACHMENT_META)
        : [];
    requireThat(names.length === 1, 'not_found', `attachments/${attachmentId}`);
    const meta = JSON.parse(readFileSync(path.join(directory, ATTACHMENT_META), 'utf8')) as {
      mime: string;
    };
    return { id: attachmentId, name: names[0]!, mime: meta.mime, source: directory };
  });
  const temporary = writerTempDirectory(session.workspace_id ?? session.id),
    target = path.join(temporary, 'attachments');
  // A link the session put in place of its temporary directory would redirect every path below.
  requireThat(
    lstatSync(temporary, { throwIfNoEntry: false })?.isDirectory() !== false,
    'sandbox_path_replaced',
    `A writable sandbox root is no longer a real directory: ${temporary}`,
  );
  // The session can write here: a link it planted is removed, never followed.
  if (lstatSync(target, { throwIfNoEntry: false })?.isDirectory() === false) unlinkSync(target);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  // Checked before anything in it is removed, so a swapped folder cannot point the removals elsewhere.
  requireThat(
    realpathSync(target) === path.join(realpathSync(temporary), 'attachments'),
    'sandbox_path_replaced',
    `A writable sandbox root is no longer a real directory: ${target}`,
  );
  const attachments = found.map(({ source, ...attachment }): TurnAttachment => {
    const copy = path.join(target, `${attachment.id}-${attachment.name}`);
    if (lstatSync(copy, { throwIfNoEntry: false })) unlinkSync(copy);
    // O_NOFOLLOW guards only the last component; a directory above it may since have become a link.
    const descriptor = openSync(
      copy,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      const opened = fstatSync(descriptor),
        real = realpathSync(copy),
        found = statSync(real);
      if (!inside(temporary, real) || found.dev !== opened.dev || found.ino !== opened.ino) {
        const created = lstatSync(copy, { throwIfNoEntry: false });
        if (created?.dev === opened.dev && created.ino === opened.ino) unlinkSync(copy);
        throw new DomainError(
          'sandbox_path_replaced',
          `A writable sandbox root is no longer a real directory: ${target}`,
        );
      }
      writeFileSync(descriptor, readFileSync(path.join(source, attachment.name)));
    } finally {
      closeSync(descriptor);
    }
    return { ...attachment, path: copy };
  });
  return { ...skills, attachments };
}

const DIFF_OPTIONS = ['--no-ext-diff', '--no-textconv'];
const UNTRACKED = ['ls-files', '--others', '--exclude-standard', '-z'];
const trackedDiff = (base: string, ...extra: string[]) => [
  'diff',
  ...extra,
  ...DIFF_OPTIONS,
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

/**
 * Changed files and lines of the directory against the base commit, null when it cannot be read,
 * with the changed and untracked paths it read.
 */
async function prefetchedChanges(
  directory: string,
  base: string,
  owned?: { paths: string[]; ranges: CommitRange[] },
): Promise<{ changes: WorkbenchSession['changes']; paths?: string[] }> {
  const literal = owned ? ['--literal-pathspecs'] : [];
  const paths = owned?.paths ?? [];
  const readWorking = !owned || paths.length > 0;
  const numstat = ['diff', '--numstat', '-z', ...DIFF_OPTIONS, '--find-renames'];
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
  const untrackedFiles = untracked ? untrackedOf(untracked) : [];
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
    paths: changedPaths,
    changes: {
      files: changedPaths.length,
      additions: tracked.reduce((sum, file) => sum + (file.additions ?? 0), untrackedAdditions),
      deletions: tracked.reduce((sum, file) => sum + (file.deletions ?? 0), 0),
    },
  };
}

const untrackedOf = (untracked: GitResult) =>
  untracked.stdout.toString().split('\0').filter(Boolean);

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

function branchStatus(result: GitResult) {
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

type SessionGitFacts = Pick<WorkbenchSession, 'branch' | 'ahead' | 'behind'> & {
  clean: boolean;
  head: string;
  unmerged: boolean;
};

function sessionGitFacts(status: GitResult, distance?: GitResult): SessionGitFacts | null {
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
function readStatus(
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

interface WorktreeRead {
  /** When the entry was made, or its prefetch last read Git; WORKTREE_READ_MS counts from it. */
  at: number;
  activity: number;
  changes?: WorkbenchSession['changes'];
  /** The changed and untracked paths a prefetch read with changes. */
  paths?: string[];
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
function knownReads(read: WorktreeRead): KnownReads {
  const { changes, facts, head, last } = read;
  return {
    changes: changes !== undefined ? changes : last?.changes,
    facts: facts !== undefined ? facts : last?.facts,
    head: head !== undefined ? head : last?.head,
  };
}

/** Whether the entry read a field the entry it replaced did not show. */
const readsMoved = (read: WorktreeRead) =>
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
function worktreeRead(workspaceId: string, sessionId: string, activity: number): WorktreeRead {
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

/**
 * The changed and untracked paths a prefetch read in a session's worktree, while that read is
 * the list's current one; undefined when there is none.
 */
export function prefetchedPaths(
  ctx: ControlContext,
  projectId: string,
): (session: Session, workspaceId: string) => string[] | undefined {
  const approvals = ctx.store
    .list<Approval>('approvals')
    .filter((approval) => approval.project_id === projectId);
  const activities = sessionActivity(ctx, projectId, approvals),
    now = Date.now();
  return (session, workspaceId) => {
    const read = worktreeReads.get(workspaceId)?.get(session.id);
    return read?.activity === (activities.get(session.id)?.at ?? 0) &&
      now - read.at < WORKTREE_READ_MS
      ? read.paths
      : undefined;
  };
}

/** The checked source of a folder session's uncommitted changes. */
function folderSource(
  ctx: ControlContext,
  p: Principal,
  workspace: Workspace,
): { directory: string; base: string } | undefined {
  try {
    // The scope check runs for every principal; only the Git read is reused.
    return { directory: checkedSource(ctx, p, workspace.project_id, workspace.path), base: 'HEAD' };
  } catch (error) {
    if (error instanceof DomainError) return undefined;
    throw error;
  }
}

const PREFETCH_WORKSPACES = 8;
let prefetching = 0;
const prefetchQueue: (() => void)[] = [];

/** Runs read once fewer than PREFETCH_WORKSPACES workspace prefetches run, across all projects. */
async function prefetchSlot(read: () => Promise<void>): Promise<void> {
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

/** When the baseline of a baseline session without a title started; the interface names it by this. */
export function baselineStart(
  ctx: ControlContext,
  session: Session,
): { baseline_started_at?: number } {
  if (session.title !== undefined || !session.baseline) return {};
  const baseline = ctx.store.must<ProjectBaseline>(
    'project_baselines',
    session.baseline.baseline_id,
  );
  return { baseline_started_at: baseline.created_at };
}

/** The listed state, with idle standing for ready too: telling them apart reads the worktree. */
function listedState(
  ctx: ControlContext,
  session: Session,
  waiting: number,
  newestBaseline: string | undefined,
): WorkbenchSession['state'] {
  if (session.runtime_review)
    return session.state === 'running'
      ? 'running'
      : session.state === 'open'
        ? 'idle'
        : session.runtime_review.report
          ? 'done'
          : 'failed';
  if (!session.workspace_id) {
    const baseline = ctx.store.must<ProjectBaseline>(
      'project_baselines',
      session.baseline!.baseline_id,
    );
    return session.state === 'running'
      ? 'running'
      : waiting || (baseline.state === 'submitted' && baseline.id === newestBaseline)
        ? 'waiting'
        : baseline.state === 'running'
          ? 'idle'
          : baseline.state === 'failed'
            ? 'failed'
            : 'done';
  }
  const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id),
    // A folder session is never provisioned.
    provisioning = workspace.kind === 'in_place' ? 'ready' : workspace.provisioning?.state;
  return (
    session.outcome ??
    (session.merge?.state === 'running'
      ? 'merging'
      : provisioning === 'failed' || provisioning === 'cancelled' || session.state === 'closed'
        ? 'failed'
        : provisioning !== 'ready'
          ? 'starting'
          : waiting
            ? 'waiting'
            : session.state === 'running'
              ? 'running'
              : 'idle')
  );
}

const newestBaselineId = (ctx: ControlContext, projectId: string) =>
  ctx.store
    .list<ProjectBaseline>('project_baselines')
    .filter((baseline) => baseline.project_id === projectId)
    .at(-1)?.id;

export const TURN_ENDS = ['turn.completed', 'turn.failed', 'turn.cancelled'];

/** The waits that make a listed session waiting, by run wait reason. */
const WAITING_KIND: Partial<Record<string, WorkbenchSession['waiting_kind']>> = {
  approval: 'approval',
  question: 'question',
  baseline_review: 'baseline_review',
};

interface SessionActivity {
  /** Epoch milliseconds. */
  at: number;
  opened?: number;
  gate_counts?: {
    passed: number;
    failed: number;
    skipped: number;
    running: number;
    not_run?: number;
  };
  checked?: { at: number; failed: boolean; stale: boolean; spec: string; commit: string };
  /** A gate started and has not been checked, cancelled or ended with its merge since. */
  gating?: boolean;
}

/** Each session's newest activity and newest gate run, read from the project's events. */
function sessionActivity(
  ctx: ControlContext,
  projectId: string,
  approvals: Approval[],
): Map<string, SessionActivity> {
  const sessionOf = new Map(
    (
      ctx.store
        .statement(
          "SELECT id, data->>'$.session_id' AS session_id FROM session_turns WHERE data->>'$.project_id'=?",
        )
        .all(projectId) as { id: string; session_id: string }[]
    ).map((turn) => [turn.id, turn.session_id]),
  );
  const activity = new Map<string, SessionActivity>();
  const touch = (sessionId: string, at: number) => {
    const entry = activity.get(sessionId) ?? { at };
    entry.at = Math.max(entry.at, at);
    activity.set(sessionId, entry);
    return entry;
  };
  for (const approval of approvals)
    if (approval.session_id) touch(approval.session_id, approval.created_at);
  const kinds = [
    'session.opened',
    'session.merged',
    'session.merge_blocked',
    'session.merge_cancelled',
    'session.merge_cancel_requested',
    'session.gate_run_requested',
    'session.gate_started',
    'session.gate_checked',
    'session.gate_step_checked',
    'session.gate_run_cancelled',
    'session.gate_run_failed',
    'session.discarded',
    'session.closed',
    'turn.running',
    ...TURN_ENDS,
  ];
  // Only the gate counts read a payload; the turn events' payloads stay unread.
  const payloadKinds = [
    'session.gate_started',
    'session.gate_run_requested',
    'session.gate_step_checked',
    'session.gate_checked',
  ];
  const rows = ctx.store
    .statement(
      `SELECT kind, aggregate_id, created_at, CASE WHEN kind IN (${payloadKinds.map(() => '?').join(',')}) THEN payload END AS payload FROM events INDEXED BY events_project_kind WHERE project_id=? AND kind IN (${kinds.map(() => '?').join(',')}) ORDER BY sequence`,
    )
    .all(...payloadKinds, projectId, ...kinds) as {
    kind: string;
    aggregate_id: string;
    created_at: number;
    payload: string | null;
  }[];
  for (const event of rows) {
    const turnSession = sessionOf.get(event.aggregate_id),
      entry = touch(turnSession ?? event.aggregate_id, event.created_at);
    if (event.kind === 'session.opened') entry.opened = event.created_at;
    if (event.kind === 'session.gate_started' || event.kind === 'session.gate_run_requested') {
      const payload = JSON.parse(event.payload!) as { commands?: unknown[] };
      entry.gating = true;
      entry.gate_counts = {
        passed: 0,
        failed: 0,
        skipped: 0,
        running: payload.commands?.length ?? 0,
      };
    } else if (
      event.kind === 'session.gate_run_cancelled' ||
      event.kind === 'session.gate_run_failed' ||
      event.kind === 'session.merge_cancelled' ||
      event.kind === 'session.merge_blocked'
    ) {
      entry.gating = false;
      if (entry.gate_counts) entry.gate_counts.running = 0;
    } else if (
      event.kind === 'session.gate_step_checked' ||
      event.kind === 'session.gate_checked'
    ) {
      const { results, check_spec_hash, commit, total } = JSON.parse(event.payload!) as {
        results: NonNullable<LandingItem['gate_results']>;
        check_spec_hash: string;
        commit: string;
        total?: number;
      };
      const before = entry.gate_counts;
      entry.gate_counts = {
        passed: results.filter((result) => result.state !== 'skipped' && !gateFailed(result))
          .length,
        failed: results.filter(gateFailed).length,
        skipped: results.filter((result) => result.state === 'skipped').length,
        running: event.kind === 'session.gate_checked' ? 0 : total! - results.length,
      };
      // The run's planned total is in the counts its start or last step left.
      const notRun = before
        ? before.passed +
          before.failed +
          before.skipped +
          before.running +
          (before.not_run ?? 0) -
          results.length
        : 0;
      if (event.kind === 'session.gate_checked' && notRun > 0) entry.gate_counts.not_run = notRun;
      if (event.kind === 'session.gate_step_checked') continue;
      entry.gating = false;
      entry.checked = {
        at: event.created_at,
        failed: results.some(gateFailed),
        stale: false,
        spec: check_spec_hash,
        commit,
      };
    } else if (turnSession && entry.checked && TURN_ENDS.includes(event.kind))
      // The run checked the head it started on; a turn ending since may have committed.
      entry.checked.stale = true;
  }
  return activity;
}

interface ListedSession {
  session: Session;
  requests: Approval[];
  state: WorkbenchSession['state'];
  activity: SessionActivity | undefined;
  workspace?: Workspace;
  commands?: ReturnType<typeof gateCommands>;
  /** The workspace's Git reads; absent when the list does not read the worktree. */
  cached?: WorktreeRead;
}

type ListedRead = ListedSession & { workspace: Workspace; cached: WorktreeRead };

/** The project's listed sessions with their state, and the cache entry of each the list reads Git for. */
function listedSessions(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
  readChanges: boolean,
  action = 'project.read',
): ListedSession[] {
  projectAccess(ctx, p, projectId, action);
  const approvals = ctx.store
    .list<Approval>('approvals')
    .filter((approval) => approval.project_id === projectId);
  const pending = approvals.filter(
    (approval) => approval.kind === 'permission' && approval.state === 'pending',
  );
  const newestBaseline = newestBaselineId(ctx, projectId);
  const activities = sessionActivity(ctx, projectId, approvals),
    project = ctx.store.must<Project>('projects', projectId);
  return ctx.store
    .list<Session>('sessions')
    .filter(
      (session) =>
        session.project_id === projectId &&
        (session.workspace_id || session.baseline || session.runtime_review),
    )
    .map((session) => {
      const requests = pending.filter((approval) => approval.session_id === session.id);
      const state = listedState(ctx, session, requests.length, newestBaseline),
        activity = activities.get(session.id);
      if (!session.workspace_id) return { session, requests, state, activity };
      const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id);
      return {
        session,
        requests,
        state,
        activity,
        workspace,
        // An adopted folder session has no merge gate.
        commands:
          workspace.kind === 'in_place' && !session.in_place
            ? undefined
            : gateCommands(ctx, project, workspace, session),
        ...(readChanges && workspaceReady(workspace) && workspace.removed_at === undefined
          ? { cached: worktreeRead(workspace.id, session.id, activity?.at ?? 0) }
          : {}),
      };
    });
}

type GitStep = { read: 'changes'; directory: string; base: string } | { read: 'facts' | 'head' };

interface ListedGit {
  changes: WorkbenchSession['changes'];
  worktree: { clean: boolean; head: string; unmerged: boolean } | null;
  head: string | undefined;
}

/** The commit the session's changes count from: the project folder's HEAD when a folder session opened. */
const sessionBase = (session: Session, workspace: Workspace) =>
  workspace.kind === 'in_place' ? session.in_place?.base_sha : workspace.base_sha;

/** The worktree facts a listed session's state reads; null when its state reads none. */
function stateWorktree(
  session: Session,
  workspace: Workspace,
  state: WorkbenchSession['state'],
  facts: SessionGitFacts | null | undefined,
): ListedGit['worktree'] {
  // Ready means mergeable work, whatever files it changes.
  return (workspace.kind !== 'in_place' || sessionBase(session, workspace)) && state === 'idle'
    ? (facts ?? null)
    : null;
}

/** Whether a merge the user starts commits the session's uncommitted files first: a worktree session the user opened or a conductor. */
const commitsOnMerge = (ctx: ControlContext, session: Session) =>
  !session.in_place && (!usesPantheonTools(ctx, session) || !!session.conductor);

/** Whether landing or merging commits the session's uncommitted files first. */
const commitsOnLand = (ctx: ControlContext, session: Session) =>
  !!session.in_place || commitsOnMerge(ctx, session);

/** Commits on the base and nothing uncommitted, or uncommitted files the merge commits. */
const listsReady = (
  ctx: ControlContext,
  session: Session,
  workspace: Workspace,
  worktree: ListedGit['worktree'],
) =>
  !!worktree &&
  !worktree.unmerged &&
  (!session.in_place || folderWork(ctx, session.id).paths.size > 0) &&
  (worktree.clean
    ? worktree.head !== sessionBase(session, workspace)
    : commitsOnLand(ctx, session));

/** What the list shows of the worktree from the cached reads, or the next read the cache lacks. */
function listedGit(ctx: ControlContext, p: Principal, listed: ListedRead): ListedGit | GitStep {
  const { session, workspace, cached } = listed,
    base = sessionBase(session, workspace);
  const source = ['starting', 'failed', 'merged', 'discarded'].includes(listed.state)
    ? undefined
    : workspace.kind === 'in_place'
      ? folderSource(ctx, p, workspace)
      : { directory: workspace.path, base: base! };
  if ((workspace.kind !== 'in_place' || base) && cached.facts === undefined)
    return { read: 'facts' };
  if (source && cached.changes === undefined) return { read: 'changes', ...source };
  const changes = source ? cached.changes! : null;
  const worktree = stateWorktree(session, workspace, listed.state, cached.facts);
  // A commit or rollback outside a turn also moves HEAD off the commit the run checked.
  // Facts read before an empty commit would hide it, so a worktree without changed files reads HEAD too.
  const readsHead =
    !!listed.activity?.checked &&
    !!listed.commands?.length &&
    !!changes &&
    (!worktree || !changes.files);
  if (readsHead && cached.head === undefined) return { read: 'head' };
  return {
    changes,
    worktree,
    head: readsHead ? (cached.head ?? undefined) : worktree?.head,
  };
}

/** What the list shows of the worktree from the cached reads alone; a read not cached shows as unknown. */
function cachedListedGit(ctx: ControlContext, p: Principal, listed: ListedRead): ListedGit {
  const cached = { ...listed.cached, ...knownReads(listed.cached) };
  for (;;) {
    const next = listedGit(ctx, p, { ...listed, cached });
    if (!('read' in next)) return next;
    cached[next.read] = null;
  }
}

async function prefetchListedGit(
  ctx: ControlContext,
  p: Principal,
  listed: ListedRead,
  observed: Map<string, Promise<void>>,
) {
  const { workspace, cached } = listed;
  for (;;) {
    const next = listedGit(ctx, p, listed);
    if (!('read' in next)) return;
    if (next.read === 'changes') {
      let owned;
      if (listed.session.in_place?.base_sha) {
        if (!cached.facts) {
          cached.changes = null;
          continue;
        }
        const root = workspace.source!;
        if (!observed.has(root)) observed.set(root, observeFolder(ctx, listed.session, 'read'));
        await observed.get(root);
        const work = folderWork(ctx, listed.session.id);
        owned = {
          paths: cached.facts.clean ? [] : [...work.paths.keys()],
          ranges: await reachableFolderRanges(next.directory, work.ranges, cached.facts.head),
        };
      }
      ({ changes: cached.changes, paths: cached.paths } = await prefetchedChanges(
        next.directory,
        next.base,
        owned,
      ));
    } else if (next.read === 'facts') {
      cached.facts = sessionGitFacts(
        // A read from before the session's last activity may not show what that activity did.
        await readStatus(workspace.path, await worktreeStatusArgs(), workspace.id, cached.activity),
        workspace.source_branch
          ? await runGit(
              workspace.path,
              [
                'rev-list',
                '--left-right',
                '--count',
                `HEAD...refs/heads/${workspace.source_branch}`,
                '--',
              ],
              undefined,
              true,
            )
          : undefined,
      );
    } else cached.head = headOf(await runGit(workspace.path, HEAD_COMMIT, undefined, true));
    cached.at = Date.now();
  }
}

/**
 * Runs the Git reads sessionList would run, asynchronously, into its cache; emits
 * workspace.repository_changed when a read this call started found what the list did not show.
 */
export function prefetchWorktreeReads(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
): Promise<void> {
  const observed = new Map<string, Promise<void>>();
  const started: WorktreeRead[] = [],
    awaited: Promise<void>[] = [];
  const reads = listedSessions(ctx, p, projectId, true)
    .filter((listed): listed is ListedRead => !!listed.cached)
    .map((listed) => {
      const { cached } = listed;
      if (!cached.prefetch) {
        started.push(cached);
        cached.reading = true;
        cached.prefetch = prefetchSlot(() => prefetchListedGit(ctx, p, listed, observed)).finally(
          () => delete cached.reading,
        );
      }
      if (!cached.aged) awaited.push(cached.prefetch);
      return cached.prefetch;
    });
  const work: Promise<void> = Promise.all(reads)
    .then(() => {
      if (ctx.closing || !started.some(readsMoved)) return;
      // Clients read the list again only after an event.
      ctx.store.event(
        'workspace.repository_changed',
        ctx.store.must<Project>('projects', projectId),
        projectId,
        {},
      );
      ctx.changed();
    })
    .finally(() => ctx.completions.delete(work));
  ctx.completions.add(work);
  // Reads that only aged out land later with their event; racing work keeps its failure handled.
  return Promise.race([work, Promise.all(awaited).then(() => undefined)]);
}

/** The listed session's gate without its counts; head is the worktree HEAD the list read, if any. */
function listedGate(
  ctx: ControlContext,
  { session, activity, commands }: ListedSession,
  head: string | undefined,
): Omit<NonNullable<WorkbenchSession['gate']>, 'passed' | 'failed' | 'running'> | undefined {
  const checked = activity?.checked;
  return !commands?.length
    ? undefined
    : session.gate_run?.state === 'cancelling' || session.gate_run?.state === 'cancelled'
      ? { state: session.gate_run.state }
      : session.gate_run?.state === 'failed'
        ? {
            state: 'failed',
            ...(session.gate_run.finished_at
              ? { finished_at: new Date(session.gate_run.finished_at).toISOString() }
              : {}),
          }
        : gateOperationActive(session) ||
            runningGates(ctx).has(session.id) ||
            (session.merge?.state === 'running' && activity?.gating)
          ? { state: 'running' }
          : checked
            ? {
                state:
                  checked.stale ||
                  checked.spec !== hash(commands) ||
                  (head !== undefined && head !== checked.commit)
                    ? 'stale'
                    : checked.failed
                      ? 'failed'
                      : 'passed',
                finished_at: new Date(checked.at).toISOString(),
              }
            : undefined;
}

/** The state, merge and gate of the project's listed sessions as sessionList(…, false) lists them. */
export function listedOutcomes(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
  action: string,
): (Pick<WorkbenchSession, 'id' | 'state' | 'merge'> & { gate: ReturnType<typeof listedGate> })[] {
  return listedSessions(ctx, p, projectId, false, action).map((each) => ({
    id: each.session.id,
    state: each.state,
    merge: each.workspace && each.session.merge ? publicMerge(each.session.merge) : null,
    gate: listedGate(ctx, each, undefined),
  }));
}

/** When the session's running send turn last started running; empty when none runs or no event says. */
function turnStartedAt(
  ctx: ControlContext,
  turns: readonly Pick<SessionTurn, 'id' | 'kind' | 'state'>[],
): { turn_started_at?: string } {
  const running = turns.findLast((turn) => turn.kind === 'send' && turn.state === 'running');
  const started = running && latestEvent(ctx, running.id, 'turn.running');
  return started ? { turn_started_at: new Date(started.created_at).toISOString() } : {};
}

/**
 * Runs no Git: true and 'cached' show the reads prefetchWorktreeReads cached, and a read not cached
 * yet as unknown; false skips the worktree reads, so ready sessions list as idle. action is the
 * method the access check names.
 */
export function sessionList(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
  readChanges: boolean | 'cached' = true,
  action = 'project.read',
): WorkbenchSession[] {
  const listed = listedSessions(ctx, p, projectId, readChanges !== false, action);
  const firstRoot = ctx.store.must<Project>('projects', projectId).roots[0];
  // Free text is read as JSON and parsed here: ->> would not keep a lone surrogate.
  type ListedTurn = Pick<SessionTurn, 'id' | 'session_id' | 'kind' | 'state'> & {
    delivery_reason: string | null;
    rolled_back: number | null;
    usage: string | null;
  };
  const latestSends = new Map<string, ListedTurn>(),
    // The usage JSON of each session's newest turn that reports context tokens.
    latestContexts = new Map<string, string>(),
    firstInputs = new Map<string, { text: string; at: string }>();
  const initialInputs = new Set<string>();
  const queued = ctx.store
    .statement(
      "SELECT e.created_at, t.data->>'$.session_id' AS session_id, t.data->>'$.origin' AS origin, t.data->'$.input' AS input FROM events e INDEXED BY events_project_kind JOIN session_turns t ON t.id=e.aggregate_id WHERE e.project_id=? AND e.kind='turn.queued' ORDER BY e.sequence",
    )
    .all(projectId) as {
    created_at: number;
    session_id: string;
    origin: SessionTurn['origin'] | null;
    input: string;
  }[];
  for (const turn of queued) {
    // Analysis marks both its generated first turn and user follow-ups as reflection.
    const generated =
      turn.origin && (turn.origin !== 'reflection' || !initialInputs.has(turn.session_id));
    initialInputs.add(turn.session_id);
    if (!generated && !firstInputs.has(turn.session_id))
      firstInputs.set(turn.session_id, {
        text: (JSON.parse(turn.input) as string).slice(0, 200),
        at: new Date(turn.created_at).toISOString(),
      });
  }
  const projectTurns = ctx.store
    .statement(
      "SELECT id, data->>'$.session_id' AS session_id, data->>'$.kind' AS kind, data->>'$.state' AS state, data->'$.delivery_reason' AS delivery_reason, data->>'$.rolled_back' AS rolled_back, CASE WHEN json_type(data,'$.usage.context_tokens') IS NOT NULL THEN data->'$.usage' END AS usage FROM session_turns WHERE data->>'$.project_id'=? ORDER BY rowid",
    )
    .all(projectId) as ListedTurn[];
  for (const turn of projectTurns) {
    if (turn.kind === 'send' && !turn.rolled_back) latestSends.set(turn.session_id, turn);
    if (turn.usage !== null) latestContexts.set(turn.session_id, turn.usage);
  }
  const sessionTurns = new Map<string, ListedTurn[]>();
  for (const turn of projectTurns)
    sessionTurns.set(turn.session_id, [...(sessionTurns.get(turn.session_id) ?? []), turn]);
  const times = runTimes(
      ctx,
      projectId,
      new Map(projectTurns.map((turn) => [turn.id, turn.session_id])),
    ),
    now = ctx.store.now();
  const compactions = new Map<string, number>();
  for (const event of ctx.store
    .statement(
      "SELECT aggregate_id FROM events INDEXED BY events_project_kind WHERE project_id=? AND kind='agent.context.compacted'",
    )
    .all(projectId) as { aggregate_id: string }[])
    compactions.set(event.aggregate_id, (compactions.get(event.aggregate_id) ?? 0) + 1);
  const latestErrors = new Map<string, string>(),
    latestErrorCodes = new Map<string, string>();
  // A payload field that is not a string reads as null.
  const text = (field: string, as: '->' | '->>') =>
    `CASE WHEN json_type(payload,'$.${field}')='text' THEN payload${as}'$.${field}' END AS ${field}`;
  for (const event of ctx.store
    .statement(
      `SELECT kind, aggregate_id, ${text('turn_id', '->>')}, ${text('error_code', '->')}, ${text('error', '->')} FROM events INDEXED BY events_project_kind WHERE project_id=? AND kind IN ('turn.failed','turn.cancelled','agent.turn.completed') ORDER BY sequence`,
    )
    .all(projectId) as {
    kind: string;
    aggregate_id: string;
    turn_id: string | null;
    error_code: string | null;
    error: string | null;
  }[]) {
    // The runtime's own code comes on its completion event, keyed by turn_id; a launch failure's on turn.failed.
    const turnId = event.kind === 'agent.turn.completed' ? event.turn_id : event.aggregate_id;
    if (turnId === null) continue;
    if (event.error_code !== null) latestErrorCodes.set(turnId, JSON.parse(event.error_code));
    if (event.kind !== 'agent.turn.completed' && event.error !== null)
      latestErrors.set(turnId, JSON.parse(event.error));
  }
  // Each spawned session's turns its main agent was told of, as session and turn id.
  const toldTurns = new Set(
    (
      ctx.store
        .statement(
          "SELECT aggregate_id, payload->>'$.turn_id' AS turn_id FROM events INDEXED BY events_project_kind WHERE project_id=? AND kind='session.spawner_notified'",
        )
        .all(projectId) as { aggregate_id: string; turn_id: string | null }[]
    ).map((event) => `${event.aggregate_id}\0${event.turn_id}`),
  );
  const restorable = restorableTurns(ctx, projectId);
  return listed.map((each): WorkbenchSession => {
    const { session, requests, state, activity, workspace, cached } = each;
    const latestTurn = latestSends.get(session.id);
    const turnError = (
      latestTurn &&
      (latestErrors.get(latestTurn.id) ??
        (latestTurn.delivery_reason === null
          ? undefined
          : (JSON.parse(latestTurn.delivery_reason) as string | null)))
    )?.slice(0, 200);
    const turnErrorCode =
      latestTurn && ['failed', 'cancelled'].includes(latestTurn.state)
        ? latestErrorCodes.get(latestTurn.id)
        : undefined;
    const waiting = requests.length;
    const request = [...requests].sort((a, b) => a.created_at - b.created_at)[0];
    const usageJson = latestContexts.get(session.id);
    const usage =
      usageJson === undefined
        ? undefined
        : (JSON.parse(usageJson) as NonNullable<SessionTurn['usage']>);
    const marks = {
      ...(session.pinned_at ? { pinned_at: session.pinned_at } : {}),
      ...(session.archived_at ? { archived_at: session.archived_at } : {}),
      ...(session.snoozed_at ? { snoozed_at: session.snoozed_at } : {}),
      ...(session.backend_id ? { backend_id: session.backend_id } : {}),
      ...(session.forked_from ? { forked_from: session.forked_from } : {}),
      ...(session.spawned_by ? { spawned_by: session.spawned_by } : {}),
      ...(session.conductor ? { conductor: true as const } : {}),
    };
    const goal = firstInputs.get(session.id);
    const fastModel = sessionModel(ctx, session)?.fast || session.fast;
    const facts = {
      ...(fastModel ? { fast_mode: { on: session.fast === true, ...session.fast_mode } } : {}),
      ...(ultracodeSession(session) ? { ultracode: session.ultracode === true } : {}),
      remote_pull: session.remote_pull ?? {
        status: 'not_needed' as const,
        changed_at: new Date(activity?.opened ?? 0).toISOString(),
      },
      ...(goal ? { goal } : {}),
      ...turnStartedAt(ctx, sessionTurns.get(session.id) ?? []),
      ...(session.device_id ? { device_id: session.device_id } : {}),
      compaction_count: compactions.get(session.id) ?? 0,
      ...(session.auto_compact_at_tokens !== undefined
        ? { auto_compact_at_tokens: session.auto_compact_at_tokens }
        : {}),
      ...(session.enabled_user_connectors !== undefined
        ? { enabled_user_connectors: session.enabled_user_connectors }
        : {}),
      ...(latestTurn
        ? {
            last_turn: {
              id: latestTurn.id,
              state: latestTurn.state,
              ...(turnError ? { error: turnError } : {}),
              ...(turnErrorCode ? { error_code: turnErrorCode } : {}),
              ...(session.spawned_by && toldTurns.has(`${session.id}\0${latestTurn.id}`)
                ? { told_main_agent: true as const }
                : {}),
            },
          }
        : {}),
      ...(request
        ? {
            waiting_request: {
              id: request.id,
              revision: request.revision,
              tool: request.tool ?? '',
              ...(request.input_summary ? { detail: request.input_summary } : {}),
            },
          }
        : {}),
      ...(usage?.context_window !== undefined
        ? { context: { used_tokens: usage.context_tokens!, window_tokens: usage.context_window } }
        : {}),
      ...(session.pull_request ? { pull_request: session.pull_request } : {}),
      // As session.rollback, which restores files only of an open session in a git worktree.
      ...(restorable.has(session.id) && !session.outcome && gitWorkspace(ctx, session)
        ? { checkpoint_turn_id: restorable.get(session.id) }
        : {}),
      workspace_kind: 'linked_worktree' as const,
      reconciling: session.state === 'reconciling',
      stopping: !!session.stop_pending || (!!session.stop_requested && !session.outcome),
      created_at: new Date(activity?.opened ?? 0).toISOString(),
      last_activity_at: new Date(activity?.at ?? 0).toISOString(),
    };
    const withRun = (shown: WorkbenchSession): WorkbenchSession => {
      const run = sessionRun(
          ctx,
          session,
          shown,
          sessionTurns.get(session.id) ?? [],
          requests,
          times.get(session.id) ?? {},
          now,
        ),
        waitingKind = shown.state === 'waiting' ? WAITING_KIND[run.wait?.reason ?? ''] : undefined,
        running =
          session.state === 'closed'
            ? 0
            : sessionTasks(ctx, session.id).tasks.filter((task) => task.state === 'running').length;
      return {
        ...shown,
        run,
        ...(running ? { tasks: { running } } : {}),
        ...(waitingKind ? { waiting_kind: waitingKind } : {}),
        ...(session.recap ? { recap: session.recap } : {}),
      };
    };
    if (!workspace)
      return withRun({
        id: session.id,
        ...(session.runtime_review ? { runtime_review: true } : {}),
        title: session.title ?? '',
        ...baselineStart(ctx, session),
        runtime: session.runtime,
        model: session.reported_model ?? session.requested_model ?? null,
        effort: session.requested_effort ?? null,
        permission_mode: session.permission_mode ?? 'ask',
        workspace_id: null,
        state,
        waiting,
        changes: null,
        merge: null,
        ...facts,
        ...marks,
      });
    const { changes, worktree, head } = !cached
      ? { changes: null, worktree: null, head: undefined }
      : cachedListedGit(ctx, p, { ...each, workspace, cached });
    const gitFacts = cached && knownReads(cached).facts;
    const gate = listedGate(ctx, each, head);
    return withRun({
      id: session.id,
      title: session.title ?? '',
      runtime: session.runtime,
      model: session.reported_model ?? session.requested_model ?? null,
      effort: session.requested_effort ?? null,
      permission_mode: session.permission_mode ?? 'ask',
      workspace_id: workspace.id,
      state: listsReady(ctx, session, workspace, worktree) ? 'ready' : state,
      waiting,
      changes,
      merge: session.merge ? publicMerge(session.merge) : null,
      ...facts,
      workspace_kind: workspace.kind,
      ...(session.in_place ? { lands: true as const } : {}),
      ...(holdsFolder(
        ctx,
        session,
        workspace,
        firstRoot,
        waiting > 0 ||
          !!sessionTurns
            .get(session.id)
            ?.some((t) => t.state === 'queued' || t.state === 'running'),
      )
        ? { holds_folder: true as const }
        : {}),
      ...(session.worktree_reason
        ? {
            worktree_reason: {
              holder_session_id: session.worktree_reason.holder_session_id,
              holder_title:
                ctx.store.get<Session>('sessions', session.worktree_reason.holder_session_id)
                  ?.title ?? '',
            },
          }
        : {}),
      ...(gitFacts
        ? { branch: gitFacts.branch, ahead: gitFacts.ahead, behind: gitFacts.behind }
        : {}),
      ...(gate
        ? {
            gate: {
              ...gate,
              ...(activity?.gate_counts ?? { passed: 0, failed: 0, skipped: 0, running: 0 }),
            },
          }
        : {}),
      ...marks,
    });
  });
}

/** The merge as the session list shows it, without what only the daemon reads. */
function publicMerge(merge: NonNullable<Session['merge']>) {
  const {
    landing: _landing,
    allow_out_of_scope: _allowed,
    allowed_files: _allowedFiles,
    conflict_tasks: _conflictTasks,
    ...shown
  } = merge;
  return shown;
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
  const range = [...DIFF_OPTIONS, '--find-renames', from, to, '--'];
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
  const listed = untracked.stdout.toString().split('\0').filter(Boolean),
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
          ? await indexed(['diff', '--numstat', '-z', ...DIFF_OPTIONS, '--'], bound.max_buffer)
          : added;
      if (counted && counted.exit_code !== 0) failed();
      if (!counted) truncated = true;
      else {
        stats = new Map(numstatFiles(counted.stdout).map((file) => [file.path, file] as const));
        if (!(await append((max_buffer) => indexed(['diff', ...DIFF_OPTIONS, '--'], max_buffer))))
          failed();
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

const nativeKeys = (ctx: ControlContext, sessionId: string) =>
  [...ctx.handles]
    .filter(([, handle]) => handle.platform_session_id === sessionId)
    .map(([key]) => key);

/** Closes the session's native processes; false when one did not confirm it stopped. */
async function closeNativeProcesses(ctx: ControlContext, sessionId: string): Promise<boolean> {
  await Promise.all(
    nativeKeys(ctx, sessionId).map((key) => stopTurn(ctx, key, undefined, 'close')),
  );
  return !nativeKeys(ctx, sessionId).length;
}

const NO_MERGE_GATE = 'A session in the user folder has no merge gate';

/** Refuses a session in the user's own folder, which has no worktree to check, merge, discard or move. */
function refuseInPlace(ctx: ControlContext, session: Session, message: string): void {
  requireThat(
    !session.workspace_id ||
      ctx.store.must<Workspace>('workspaces', session.workspace_id).kind !== 'in_place',
    'invalid_state',
    message,
  );
}

/** Refuses a session adopted in the user's own folder; one the user opened there gates, lands and discards. */
function refuseAdopted(ctx: ControlContext, session: Session, message: string): void {
  if (!session.in_place) refuseInPlace(ctx, session, message);
}

function holdsFolder(
  ctx: ControlContext,
  session: Session,
  workspace: Workspace,
  firstRoot: string | undefined,
  active: boolean,
) {
  return (
    workspace.kind === 'in_place' &&
    workspace.source === firstRoot &&
    session.state !== 'closed' &&
    !session.outcome &&
    !session.archived_at &&
    (active || folderWork(ctx, session.id).paths.size > 0)
  );
}

function folderWriter(ctx: ControlContext, project: Project) {
  const active = ctx.store
    .statement(
      `
    SELECT data->>'$.session_id' AS id FROM session_turns WHERE data->>'$.project_id'=? AND data->>'$.state' IN ('queued','running')
    UNION SELECT data->>'$.session_id' FROM approvals WHERE data->>'$.project_id'=? AND data->>'$.state'='pending'
  `,
    )
    .all(project.id, project.id) as { id: string }[];
  const busy = new Set(active.map((row) => row.id));
  return ctx.store.list<Session>('sessions').find((session) => {
    if (session.project_id !== project.id || !session.workspace_id) return false;
    const workspace = ctx.store.get<Workspace>('workspaces', session.workspace_id);
    return (
      !!workspace && holdsFolder(ctx, session, workspace, project.roots[0], busy.has(session.id))
    );
  });
}

/** The caller owns the transaction; the session's native process has ended. */
export function discardSession(
  ctx: ControlContext,
  sessionId: string,
  cause: string,
  remove = true,
): Session {
  unsnooze(ctx, sessionId, 'session_ended', cause);
  const current = ctx.store.must<Session>('sessions', sessionId);
  const next = ctx.store.update(
    'sessions',
    { ...current, state: 'closed' as const, outcome: 'discarded' as const, merge: undefined },
    current.revision,
  );
  ctx.store.event('session.discarded', next, next.project_id, {}, cause);
  if (next.workspace_id) forgetWorktreeReads(next.workspace_id);
  // The folder of a folder session is the user's own checkout.
  if (
    remove &&
    next.workspace_id &&
    ctx.store.must<Workspace>('workspaces', next.workspace_id).kind !== 'in_place'
  )
    ctx.store.enqueue('workspace.remove', {
      workspace_id: next.workspace_id,
      reason: 'discarded',
    });
  return next;
}

/**
 * Discards the worktree session; one with a native process keeps the stop on its row and is
 * discarded once the process confirms it stopped, by recovery when the daemon restarts first.
 */
export function stopWorktreeSession(
  ctx: ControlContext,
  session: Session,
  stop: { reason: string; by: 'user' | 'agent' },
  cause: string,
): Session {
  // A merge may already have moved the source; it records its own result.
  requireThat(
    session.merge?.state !== 'running',
    'merge_in_progress',
    'Wait for the merge of the session to end',
  );
  const marked = ctx.store.update(
    'sessions',
    { ...session, stop_requested: { ...stop, at: ctx.store.now() } },
    session.revision,
  );
  ctx.store.event(
    'session.stop_requested',
    marked,
    marked.project_id,
    marked.stop_requested,
    cause,
  );
  const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id!);
  if (['queued', 'running'].includes(workspace.provisioning?.state ?? '')) {
    // Provisioning removes the worktree once its cancellation has stopped Git.
    cancelProvisioning(ctx, workspace, cause);
    failWorkbenchTurns(ctx, marked, 'Session discarded');
    return discardSession(ctx, session.id, cause, false);
  }
  if (!nativeKeys(ctx, session.id).length) {
    // Nothing can confirm the end of a process a restart left without a stored identity; the user discards it.
    if (
      session.state === 'reconciling' &&
      !session.process_identity &&
      !nativeTurnActive(ctx, session) &&
      stop.by === 'user'
    ) {
      failWorkbenchTurns(ctx, marked, 'Session discarded');
      return discardSession(ctx, session.id, cause);
    }
    // A process still starting is closed by finishStops, one a restart left by reconcile.
    if (
      session.state === 'reconciling' ||
      session.process_identity ||
      nativeTurnActive(ctx, session)
    )
      return marked;
    failWorkbenchTurns(ctx, marked, 'Session discarded');
    return discardSession(ctx, session.id, cause);
  }
  closeStopped(ctx, session.id, cause);
  return marked;
}

// Sessions whose stop is closing their native processes.
const stopsClosing = new WeakMap<ControlContext, Set<string>>();

/** Closes the stopped session's native processes once the command commits, then discards it. */
function closeStopped(ctx: ControlContext, sessionId: string, cause: string): void {
  let closing = stopsClosing.get(ctx);
  if (!closing) stopsClosing.set(ctx, (closing = new Set()));
  closing.add(sessionId);
  const failed = (error: string): void => {
    const current = ctx.store.must<Session>('sessions', sessionId);
    ctx.store.event('session.discard_failed', current, current.project_id, { error }, cause);
  };
  // A rolled-back command, or a stop that has ended since, leaves the session and its process be.
  const committed = afterCommit(ctx);
  const stopping = () => {
    const current = ctx.store.get<Session>('sessions', sessionId);
    return committed() && !!current?.stop_requested && !current.outcome;
  };
  // The worktree is removed only after its native process has closed.
  const completion = Promise.resolve()
    .then(() => (stopping() ? closeNativeProcesses(ctx, sessionId) : undefined))
    .then(
      (closed) =>
        rollbackTransaction(ctx, () => {
          if (closed === undefined || !stopping()) return;
          if (!closed) failed('The native process did not confirm it stopped');
          else discardStopped(ctx, sessionId, cause);
        }),
      (error: unknown) => ctx.store.transaction(() => failed(String(error))),
    )
    .finally(() => {
      closing.delete(sessionId);
      ctx.completions.delete(completion);
      ctx.changed();
    });
  ctx.completions.add(completion);
}

/**
 * Carries on each stop that could not finish when it was asked: closes a process that has
 * started since, and discards a session whose retried close has since confirmed it stopped.
 */
export function finishStops(ctx: ControlContext): void {
  const closing = stopsClosing.get(ctx);
  for (const session of ctx.store.list<Session>('sessions')) {
    if (
      !session.stop_requested ||
      session.outcome ||
      session.state === 'reconciling' ||
      session.stop_pending ||
      closing?.has(session.id)
    )
      continue;
    const keys = nativeKeys(ctx, session.id);
    if (keys.length) {
      if (!keys.some((key) => ctx.cancelling.has(key))) closeStopped(ctx, session.id, '');
    } else if (!session.process_identity && !nativeTurnActive(ctx, session))
      discardStopped(ctx, session.id, '');
  }
}

const DELETE_REASON = 'Deleted by the user';

/** Discards the stopped session and removes it, or for a delete no longer admitted keeps it without its stop. */
export function discardStopped(ctx: ControlContext, sessionId: string, cause: string): void {
  const current = ctx.store.must<Session>('sessions', sessionId);
  // A main agent's close can carry any reason; only the user deletes.
  if (current.stop_requested?.reason !== DELETE_REASON || current.stop_requested.by !== 'user') {
    failWorkbenchTurns(ctx, current, 'Session discarded');
    discardSession(ctx, sessionId, cause);
    return;
  }
  try {
    admitDelete(ctx, current);
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    const { stop_requested: _, ...rest } = current;
    const kept = ctx.store.update<Session>('sessions', rest, current.revision);
    ctx.store.event(
      'session.delete_failed',
      kept,
      kept.project_id,
      { error: error.message },
      cause,
    );
    return;
  }
  const next = discardSession(ctx, sessionId, cause);
  deleteSessionRows(ctx, next, next.title ?? '', cause);
}

/** Removes the finished baseline conversation while retaining the project's assessment. */
function discardBaselineSession(ctx: ControlContext, session: Session, cause: string): Session {
  requireThat(
    sessionEnded(ctx, session.id) &&
      session.merge?.state !== 'running' &&
      !runningGates(ctx).has(session.id),
    'resource_busy',
    'Wait for the baseline session to end',
  );
  if (session.workspace_id) {
    const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id);
    requireThat(
      !['queued', 'running'].includes(workspace.provisioning?.state ?? ''),
      'resource_busy',
      'Wait for the baseline worktree to finish provisioning',
    );
  }
  const baseline = ctx.store.must<ProjectBaseline>(
    'project_baselines',
    session.baseline!.baseline_id,
  );
  const nextBaseline = ctx.store.update<ProjectBaseline>(
    'project_baselines',
    {
      ...baseline,
      session_id: undefined,
      ...(baseline.state === 'running' ? { state: 'failed', reason: 'baseline_missing' } : {}),
    },
    baseline.revision,
  );
  if (baseline.state === 'running')
    ctx.store.event(
      'project.baseline_failed',
      nextBaseline,
      session.project_id,
      {
        reason: nextBaseline.reason,
      },
      cause,
    );
  const next = discardSession(ctx, session.id, cause);
  for (const turn of ctx.store.list<SessionTurn>('session_turns')) {
    if (turn.session_id !== session.id) continue;
    for (const job of ctx.store.pending()) {
      if (job.kind === 'session.turn' && JSON.parse(job.payload).turn_id === turn.id)
        ctx.store.mark(job.id, 'done');
    }
    ctx.store.remove('session_turns', turn.id, turn.revision);
  }
  for (const approval of ctx.store.list<Approval>('approvals'))
    if (approval.session_id === session.id)
      ctx.store.remove('approvals', approval.id, approval.revision);
  ctx.revokeSessionCredential?.(session.id);
  ctx.store.remove('sessions', next.id, next.revision);
  ctx.store.detachProjectIntroSession(next.id);
  return next;
}

/** The reviewer and change story sessions that worked on the session's changes. */
function helperSessions(ctx: ControlContext, sessionId: string): Session[] {
  const reviews = new Set(
      ctx.store
        .list<Review>('reviews')
        .filter((review) => review.session_id === sessionId)
        .map((review) => review.id),
    ),
    stories = new Set(
      ctx.store
        .list<ChangeStory>('change_stories')
        .filter((story) => story.workbench_session_id === sessionId)
        .map((story) => story.id),
    );
  return ctx.store
    .list<Session>('sessions')
    .filter(
      (session) =>
        (session.review_id && reviews.has(session.review_id)) ||
        (session.change_story && stories.has(session.change_story.story_id)),
    );
}

/** Refuses deleting the session while something still holds it. */
function admitDelete(ctx: ControlContext, session: Session): void {
  requireThat(
    session.outcome !== 'merged',
    'invalid_state',
    'A merged session can only be archived',
  );
  requireThat(
    session.merge?.state !== 'running' && !runningGates(ctx).has(session.id),
    'resource_busy',
    'Wait for the merge or the gate run of the session to end',
  );
  requireThat(
    ctx.store
      .list<Review>('reviews')
      .every((review) => review.session_id !== session.id || review.state !== 'running') &&
      ctx.store
        .list<ChangeStory>('change_stories')
        .every((story) => story.workbench_session_id !== session.id || story.state !== 'running') &&
      helperSessions(ctx, session.id).every((helper) => sessionEnded(ctx, helper.id)),
    'resource_busy',
    'Wait for the reviews and change stories of the session to end',
  );
  // Without a handle only a confirmed stop proves the process gone.
  requireThat(
    session.state !== 'reconciling' &&
      (nativeKeys(ctx, session.id).length > 0 ||
        (!nativeTurnActive(ctx, session) && !session.stop_pending && !session.process_identity)),
    'resource_busy',
    'Wait for the native process of the session to start, stop or be reconciled',
  );
}

/** Managed native history lies in native-sessions beside the artifacts, in the daemon's data directory. */
function removeNativeHistory(ctx: ControlContext, directories: (string | undefined)[]): void {
  let root: string;
  try {
    root = realpathSync(path.join(path.dirname(ctx.files.directory), 'native-sessions'));
  } catch {
    return;
  }
  // Sessions of one project and runtime share one directory.
  const used = ctx.store.list<Session>('sessions').flatMap((s) => {
    if (!s.native_state_dir) return [];
    try {
      return [resolvedPath(s.native_state_dir)];
    } catch {
      return [path.resolve(s.native_state_dir)];
    }
  });
  for (const directory of new Set(directories)) {
    if (!directory) continue;
    let target: string;
    try {
      target = realpathSync(directory);
    } catch {
      continue;
    }
    if (
      target !== root &&
      inside(root, target) &&
      !used.some((other) => inside(target, other) || inside(other, target))
    )
      removeAfterCommit(ctx, target);
  }
}

/** Removes the path once the running transaction, which keeps a rollback list, commits. */
function removeAfterCommit(ctx: ControlContext, target: string): void {
  const committed = afterCommit(ctx);
  queueMicrotask(() => {
    if (!committed()) return;
    try {
      rmSync(target, { recursive: true, force: true });
    } catch {
      // The delete has committed; a folder that cannot be removed stays behind.
    }
  });
}

/** Runs a transaction outside a command with a rollback list, so its file removals wait for its commit. */
export function rollbackTransaction(ctx: ControlContext, fn: () => void): void {
  const rollback: (() => void)[] = (ctx.rollback = []);
  try {
    ctx.store.transaction(fn);
  } catch (error) {
    for (const undo of rollback.reverse()) undo();
    throw error;
  } finally {
    ctx.rollback = undefined;
  }
}

/**
 * The caller owns the transaction and has ended the session. Removes the session, its turns,
 * approvals, comments, reviews, change stories and their sessions, its queued work, uploads and
 * native history; the events and the workspace row stay.
 */
function deleteSessionRows(
  ctx: ControlContext,
  session: Session,
  title: string,
  cause: string,
): void {
  const removed = [session, ...helperSessions(ctx, session.id)],
    ids = new Set(removed.map((s) => s.id));
  const turns = ctx.store
    .list<SessionTurn>('session_turns')
    .filter((turn) => ids.has(turn.session_id));
  const turnIds = new Set(turns.map((turn) => turn.id)),
    uploads = new Set(turns.flatMap((turn) => turn.attachments?.map((a) => a.id) ?? []));
  for (const job of ctx.store.pending()) {
    const payload = JSON.parse(job.payload) as { turn_id?: string; session_id?: string };
    if (turnIds.has(payload.turn_id ?? '') || ids.has(payload.session_id ?? ''))
      ctx.store.mark(job.id, 'done');
  }
  for (const turn of turns) ctx.store.remove('session_turns', turn.id, turn.revision);
  for (const approval of ctx.store.list<Approval>('approvals'))
    if (ids.has(approval.session_id ?? ''))
      ctx.store.remove('approvals', approval.id, approval.revision);
  for (const timer of ctx.store.list<{ id: string; revision: number; subject_id: string }>(
    'timers',
  ))
    if (ids.has(timer.subject_id)) ctx.store.remove('timers', timer.id, timer.revision);
  for (const comment of ctx.store.list<SessionComment>('session_comments'))
    if (ids.has(comment.session_id))
      ctx.store.remove('session_comments', comment.id, comment.revision);
  for (const review of ctx.store.list<Review>('reviews'))
    if (review.session_id === session.id) ctx.store.remove('reviews', review.id, review.revision);
  for (const story of ctx.store.list<ChangeStory>('change_stories'))
    if (story.workbench_session_id === session.id)
      ctx.store.remove('change_stories', story.id, story.revision);
  for (const visual of ctx.store.list<Visual>('visuals')) {
    if (!ids.has(visual.session_id ?? '')) continue;
    if (visual.pin)
      ctx.store.saveVisual({ ...visual, session_id: null, updated_at: ctx.store.now() });
    else ctx.store.remove('visuals', visual.id, visual.revision);
  }
  for (const sessionId of ids) ctx.store.detachProjectIntroSession(sessionId);
  for (const each of removed) {
    ctx.revokeSessionCredential?.(each.id);
    // A baseline session's discard has already removed its row.
    const row = ctx.store.get<Session>('sessions', each.id);
    if (row) ctx.store.remove('sessions', row.id, row.revision);
    if (each.workspace_id) forgetWorktreeReads(each.workspace_id);
  }
  ctx.store.event('session.deleted', session, session.project_id, { title }, cause);
  // Files go last, once every refusal above has passed.
  const kept = new Set(
    ctx.store
      .list<SessionTurn>('session_turns')
      .flatMap((turn) => turn.attachments?.map((a) => a.id) ?? []),
  );
  for (const upload of uploads)
    if (/^[A-Za-z0-9-]+$/.test(upload) && !kept.has(upload))
      removeAfterCommit(ctx, path.join(attachmentsDirectory(ctx, session.project_id), upload));
  removeNativeHistory(
    ctx,
    removed.map((s) => s.native_state_dir),
  );
  // A folder session continued a native session that stays the user's.
  if (
    session.workspace_id &&
    ctx.store.must<Workspace>('workspaces', session.workspace_id).kind === 'in_place'
  ) {
    const committed = afterCommit(ctx);
    queueMicrotask(() => {
      if (committed()) ctx.trace?.release(session.id);
    });
  }
}

const merges = new WeakMap<ControlContext, Set<string>>();
// Sessions whose session.gates.run is checking; its gate processes share the merge's key.
const gateRuns = new WeakMap<ControlContext, Set<string>>();

function runningGates(ctx: ControlContext): Set<string> {
  let running = gateRuns.get(ctx);
  if (!running) gateRuns.set(ctx, (running = new Set()));
  return running;
}

function gateOperationActive(session: Session): boolean {
  return session.gate_run?.state === 'running' || session.gate_run?.state === 'cancelling';
}

/** The session's landing owner; recovery reaps gate processes recorded under its key. */
function sessionOwner(ctx: ControlContext, session: Session, gateRunId?: string): LandingOwner {
  return {
    key: `session-${session.id}`,
    session_id: session.id,
    projectId: session.project_id,
    cancelled: () => {
      const current = ctx.store.must<Session>('sessions', session.id);
      return (
        !!current.outcome ||
        !!current.stop_requested ||
        (gateRunId !== undefined
          ? current.gate_run?.id !== gateRunId || current.gate_run.state !== 'running'
          : !!current.merge?.cancel_requested)
      );
    },
    event: (kind, payload) => {
      const current = ctx.store.must<Session>('sessions', session.id);
      if (gateRunId && (current.gate_run?.id !== gateRunId || current.gate_run.state !== 'running'))
        return;
      ctx.store.event(
        `session.${kind}`,
        ctx.store.must<Session>('sessions', session.id),
        session.project_id,
        { ...payload, ...(gateRunId ? { run_id: gateRunId } : {}) },
      );
    },
  };
}

/** Called after process reconciliation on startup; an explicit check is never silently rerun. */
export function recoverGateRuns(ctx: ControlContext): void {
  for (const session of ctx.store.list<Session>('sessions')) {
    if (!gateOperationActive(session)) continue;
    const cancelled = session.gate_run!.state === 'cancelling';
    const next = ctx.store.update(
      'sessions',
      {
        ...session,
        gate_run: {
          ...session.gate_run!,
          state: cancelled ? ('cancelled' as const) : ('failed' as const),
          finished_at: ctx.store.now(),
          ...(cancelled ? {} : { error: 'daemon_restart' }),
        },
      },
      session.revision,
    );
    ctx.store.event(
      cancelled ? 'session.gate_run_cancelled' : 'session.gate_run_failed',
      next,
      next.project_id,
      { run_id: session.gate_run!.id, ...(cancelled ? {} : { error: 'daemon_restart' }) },
    );
  }
}

function finishGateRun(
  ctx: ControlContext,
  sessionId: string,
  runId: string,
  error?: unknown,
): void {
  ctx.store.transaction(() => {
    const session = ctx.store.get<Session>('sessions', sessionId);
    if (!session || session.gate_run?.id !== runId || !gateOperationActive(session)) return;
    const cancelled = session.gate_run.state === 'cancelling';
    // Shutdown leaves the intent for startup to settle after reaping recorded processes.
    if (ctx.closing && !cancelled) return;
    const next = ctx.store.update(
      'sessions',
      {
        ...session,
        gate_run: {
          ...session.gate_run,
          state: cancelled
            ? ('cancelled' as const)
            : error
              ? ('failed' as const)
              : ('completed' as const),
          finished_at: ctx.store.now(),
          ...(error && !cancelled ? { error: String(error) } : {}),
        },
      },
      session.revision,
    );
    ctx.store.event(
      cancelled
        ? 'session.gate_run_cancelled'
        : error
          ? 'session.gate_run_failed'
          : 'session.gate_run_completed',
      next,
      next.project_id,
      { run_id: runId, ...(error && !cancelled ? { error: String(error) } : {}) },
    );
  });
}

/** The newest gate result recorded for the session, by its merge or by session.gates.run. */
export function sessionGates(ctx: ControlContext, p: Principal, sessionId: string): SessionGates {
  const session = ctx.store.must<Session>('sessions', sessionId);
  projectAccess(ctx, p, session.project_id, 'project.read');
  requireThat(session.workspace_id, 'invalid_state', 'Session has no worktree');
  const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id),
    commands = gateCommands(
      ctx,
      ctx.store.must<Project>('projects', session.project_id),
      workspace,
      session,
    );
  const checked = ctx.store
    .kindEvents(session.project_id, ['session.gate_checked'])
    .findLast((event) => event.aggregate_id === session.id);
  const payload = checked?.payload as
    { commit: string; results: NonNullable<LandingItem['gate_results']> } | undefined;
  return {
    configured: !!commands?.length,
    ...(commands?.length ? { commands: commands.map((command) => command.name) } : {}),
    running: gateOperationActive(session) || runningGates(ctx).has(session.id),
    ...(session.gate_run
      ? {
          operation: {
            id: session.gate_run.id,
            state: session.gate_run.state,
            ...(session.gate_run.error ? { error: session.gate_run.error } : {}),
          },
        }
      : {}),
    last:
      checked && payload
        ? {
            commit: payload.commit,
            checked_at: checked.created_at,
            results: payload.results.map((result) => ({
              name: result.name,
              exit_code: result.exit_code,
              timed_out: result.timed_out,
              output_tail: result.output,
              ...(result.state ? { state: result.state } : {}),
              ...(result.reason ? { reason: result.reason } : {}),
              ...(result.tests ? { tests: result.tests } : {}),
              ...(result.carried ? { carried: true } : {}),
            })),
          }
        : null,
  };
}

/** The gate_started event of each gate_checked event, by its id: the session's last start after its previous check. */
function gateStarts(events: Event[]): Map<string, Event> {
  const starts = new Map<string, Event>(),
    open = new Map<string, Event>();
  for (const event of events)
    if (event.kind === 'session.gate_started') open.set(event.aggregate_id, event);
    else {
      const started = open.get(event.aggregate_id);
      if (started) starts.set(event.event_id, started);
      open.delete(event.aggregate_id);
    }
  return starts;
}

function gateStartedAt(checked: Event, started: Event | undefined): number {
  const recorded =
    (checked.payload as { results?: NonNullable<LandingItem['gate_results']> } | undefined)
      ?.results ?? [];
  return (
    started?.created_at ??
    checked.created_at - recorded.reduce((sum, r) => sum + (r.duration_ms ?? 0), 0)
  );
}

function gateRunResult(r: NonNullable<LandingItem['gate_results']>[number]): SessionGateRunResult {
  return {
    name: r.name,
    command: r.argv,
    ...(r.state ? { state: r.state } : {}),
    ...(r.state === 'skipped' ? { skipped: true } : {}),
    ...(r.reason ? { reason: r.reason } : {}),
    exit_code: r.exit_code,
    timed_out: r.timed_out,
    duration_ms: r.duration_ms,
    ...(r.tests ? { tests: r.tests } : {}),
    ...(r.carried ? { carried: true } : {}),
  };
}

function gateRun(
  checked: Event,
  started: Event | undefined,
  configured: NonNullable<Project['gates']>[string],
): SessionGateRun {
  const payload = (checked.payload ?? {}) as {
    commit?: string;
    results?: NonNullable<LandingItem['gate_results']>;
  };
  const recorded = payload.results ?? [];
  const started_at = new Date(gateStartedAt(checked, started)).toISOString();
  const finished_at = new Date(checked.created_at).toISOString();
  // A null exit code is a command that changed the candidate or was stopped: it failed too.
  const failed = recorded.some(gateFailed);
  // Runs recorded before gate_started carried the commands fall back to the current configuration.
  const commands =
    (started?.payload as { commands?: typeof configured } | undefined)?.commands ?? configured;
  const skipped: SessionGateRunResult[] = failed
    ? commands.slice(recorded.length).map((cmd) => ({
        name: cmd.name,
        command: cmd.argv,
        skipped: true,
      }))
    : [];
  const results: SessionGateRunResult[] = [...recorded.map(gateRunResult), ...skipped];
  return {
    run_id: checked.event_id,
    commit: payload.commit ?? '',
    started_at,
    finished_at,
    results,
  };
}

/** Recorded gate runs of the session, newest first. */
export function sessionGatesHistory(
  ctx: ControlContext,
  p: Principal,
  sessionId: string,
  limit = 20,
): SessionGatesHistory {
  const session = ctx.store.must<Session>('sessions', sessionId);
  projectAccess(ctx, p, session.project_id, 'project.read');
  requireThat(session.workspace_id, 'invalid_state', 'Session has no worktree');
  const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id),
    configured =
      gateCommands(
        ctx,
        ctx.store.must<Project>('projects', session.project_id),
        workspace,
        session,
      ) ?? [];
  const events = ctx.store
    .kindEvents(session.project_id, ['session.gate_checked', 'session.gate_started'])
    .filter((event) => event.aggregate_id === session.id);
  const starts = gateStarts(events);
  const runs = events
    .filter((event) => event.kind === 'session.gate_checked')
    .reverse()
    .slice(0, limit)
    .map((checked) => gateRun(checked, starts.get(checked.event_id), configured));
  return { runs };
}

/**
 * Recorded gate runs across the project's worktree sessions and branch landings whose gate reached
 * a verdict, newest finish first; with since, newest start first.
 */
export function projectGatesHistory(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
  limit = 30,
  since?: number,
): ProjectGatesHistory {
  projectAccess(ctx, p, projectId, 'project.read');
  requireThat(
    since !== undefined || limit <= 100,
    'invalid_input',
    'A limit above 100 requires since',
  );
  const project = ctx.store.must<Project>('projects', projectId);
  const sessions = new Map(
    ctx.store
      .list<Session>('sessions')
      .filter((session) => session.project_id === projectId && session.workspace_id)
      .map((session) => [session.id, session]),
  );
  const events = ctx.store.kindEvents(projectId, ['session.gate_checked', 'session.gate_started']);
  const starts = gateStarts(events);
  // Each session's earliest check, over all its recorded runs; events come oldest first.
  const firsts = new Map<string, string>();
  for (const event of events)
    if (event.kind === 'session.gate_checked' && !firsts.has(event.aggregate_id))
      firsts.set(event.aggregate_id, event.event_id);
  const sessionRuns = events
    .filter((event) => event.kind === 'session.gate_checked' && sessions.has(event.aggregate_id))
    .reverse()
    .map((checked) => {
      const started = starts.get(checked.event_id);
      return {
        at: gateStartedAt(checked, started),
        end: checked.created_at,
        run: (): ProjectGateRun => {
          const session = sessions.get(checked.aggregate_id)!,
            workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id!),
            configured = gateCommands(ctx, project, workspace, session) ?? [];
          return {
            ...gateRun(checked, started, configured),
            session_id: session.id,
            session_title: session.title ?? '',
            ...(firsts.get(session.id) === checked.event_id ? { first: true as const } : {}),
          };
        },
      };
    });
  // A landing keeps only the results of its last gate run, without the commands it did not reach;
  // one that ended before its gate's verdict keeps the steps that ran, so it is left out. Rows from
  // before the gate's start and end were recorded tell a verdict only by how the landing ended.
  const landingRuns = ctx.store
    .list<Landing>('landings')
    .filter(
      (landing) =>
        landing.project_id === projectId &&
        landing.finished_at !== undefined &&
        (landing.gate_started_at !== undefined
          ? landing.gate_finished_at !== undefined
          : landing.state !== 'blocked' || landing.reason === 'gate_failed') &&
        !!landing.gate_results?.length,
    )
    .map((landing) => {
      const results = landing.gate_results!,
        duration = results.reduce((sum, r) => sum + (r.duration_ms ?? 0), 0),
        gated = landing.gate_started_at,
        end =
          landing.gate_finished_at ??
          (gated === undefined ? landing.finished_at! : gated + duration),
        at = gated ?? landing.started_at ?? end - duration;
      return {
        at,
        end,
        run: (): ProjectGateRun => ({
          run_id: landing.id,
          commit: landing.to_sha ?? '',
          started_at: new Date(at).toISOString(),
          finished_at: new Date(end).toISOString(),
          results: results.map(gateRunResult),
          landing_id: landing.id,
          branch: landing.branch,
          first: true,
        }),
      };
    });
  const newest = [...sessionRuns, ...landingRuns].sort((a, b) => b.end - a.end);
  const shown =
    since === undefined
      ? newest.slice(0, limit)
      : newest
          .filter((run) => run.at >= since)
          .sort((a, b) => b.at - a.at)
          .slice(0, limit);
  return { runs: shown.map(({ run }) => run()) };
}

export function projectTimeline(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
  since?: string,
): ProjectTimeline {
  projectAccess(ctx, p, projectId, 'project.read');
  ctx.store.must<Project>('projects', projectId);
  const now = ctx.store.now(),
    fromMs = since === undefined ? now - 7 * 24 * 60 * 60 * 1000 : Date.parse(since);
  const sessions = new Map(
    ctx.store
      .list<Session>('sessions')
      .filter((session) => session.project_id === projectId && session.workspace_id)
      .map((session) => [session.id, { session, events: [] as Event[] }]),
  );
  const sessionOf = new Map<string, string>();
  for (const { session } of sessions.values()) {
    sessionOf.set(session.id, session.id);
    sessionOf.set(session.workspace_id!, session.id);
  }
  for (const turn of ctx.store.list<SessionTurn>('session_turns'))
    if (sessions.has(turn.session_id)) sessionOf.set(turn.id, turn.session_id);
  for (let after = 0; ;) {
    const events = ctx.store.events(after, projectId, 256);
    if (events.length === 0) break;
    for (const event of events) {
      const sessionId = event.kind.startsWith('approval.')
        ? (event.payload as Approval).session_id
        : sessionOf.get(event.aggregate_id);
      if (sessionId) sessions.get(sessionId)?.events.push(event);
    }
    after = events[events.length - 1]!.sequence;
  }
  for (const entry of sessions.values())
    entry.events.sort((a, b) => a.created_at - b.created_at || a.sequence - b.sequence);
  const lanes = [...sessions.values()]
    .filter(({ events }) => events.length)
    .sort(
      (a, b) =>
        a.events[0]!.created_at - b.events[0]!.created_at ||
        a.events[0]!.sequence - b.events[0]!.sequence,
    )
    .flatMap(({ session, events }): ProjectTimeline['sessions'] => {
      let provisioning: NonNullable<Workspace['provisioning']>['state'] | undefined,
        merging = false,
        ready = false,
        sessionState: Session['state'] = 'open',
        outcome: Session['outcome'];
      const turns = new Set<string>(),
        started = new Set<string>(),
        pending = new Set<string>(),
        intervals: ProjectTimeline['sessions'][number]['intervals'] = [];
      // The user's own folder is never provisioned, so it is ready from the start.
      if (ctx.store.get<Workspace>('workspaces', session.workspace_id!)?.kind === 'in_place')
        provisioning = 'ready';
      for (const event of events) {
        if (event.kind === 'workspace.registered')
          provisioning = (event.payload as Workspace).provisioning?.state ?? provisioning;
        else if (event.kind === 'workspace.provisioning')
          provisioning = (event.payload as NonNullable<Workspace['provisioning']>).state;
        else if (event.kind === 'workspace.ready') provisioning = 'ready';
        else if (event.kind === 'session.opened') sessionState = (event.payload as Session).state;
        else if (event.kind === 'turn.queued' || event.kind === 'turn.running') {
          turns.add(event.aggregate_id);
          if (event.kind === 'turn.running') started.add(event.aggregate_id);
          ready = false;
          sessionState = 'running';
          merging = false;
        } else if (
          TURN_ENDS.includes(event.kind) ||
          // A steer delivered into the running turn, or refused, gets no turn end event.
          (event.kind === 'session.turn.delivery' &&
            !started.has(event.aggregate_id) &&
            ['delivered', 'failed'].includes((event.payload as { delivery: string }).delivery))
        ) {
          turns.delete(event.aggregate_id);
          if (event.kind === 'turn.completed') ready = true;
          if (sessionState === 'running' && turns.size === 0) sessionState = 'open';
        } else if (event.kind.startsWith('approval.')) {
          if ((event.payload as Approval).state === 'pending') pending.add(event.aggregate_id);
          else pending.delete(event.aggregate_id);
        } else if (event.kind === 'session.merge_started') merging = true;
        else if (event.kind === 'session.merge_blocked' || event.kind === 'session.merge_cancelled')
          merging = false;
        // A conductor's landing leaves its session open for its next work; older rows marked it direct.
        else if (event.kind === 'session.merged')
          if (session.conductor || (event.payload as { direct?: boolean }).direct)
            merging = ready = false;
          else outcome = 'merged';
        else if (event.kind === 'session.discarded') outcome = 'discarded';
        else if (event.kind === 'session.closed') sessionState = 'closed';
        else if (event.kind === 'session.reconciling' || event.kind === 'session.resume_failed')
          sessionState = 'reconciling';
        else if (event.kind === 'session.recovered' || event.kind === 'session.resumed')
          sessionState = 'open';
        const state =
          outcome ??
          (merging
            ? 'merging'
            : provisioning === 'failed' || provisioning === 'cancelled' || sessionState === 'closed'
              ? 'failed'
              : pending.size
                ? 'waiting'
                : [...turns].some((id) => started.has(id))
                  ? 'running'
                  : turns.size
                    ? 'queued'
                    : provisioning !== 'ready'
                      ? 'starting'
                      : sessionState === 'running'
                        ? 'running'
                        : ready
                          ? 'ready'
                          : 'idle');
        const at = new Date(event.created_at).toISOString(),
          last = intervals.at(-1);
        if (last?.state !== state) {
          if (last) last.to = at;
          intervals.push({ state, from: at, to: null });
        }
        // A failed session can still be discarded.
        if (state === 'merged' || state === 'discarded') {
          intervals.at(-1)!.to = at;
          break;
        }
      }
      // A lane quiet in the window still shows while it has work or awaits review.
      const open = intervals.at(-1);
      if (
        !events.some((event) => event.created_at >= fromMs) &&
        !(
          open?.to === null &&
          ['starting', 'queued', 'running', 'waiting', 'ready', 'merging'].includes(open.state)
        )
      )
        return [];
      return [
        {
          session_id: session.id,
          title: session.title ?? '',
          runtime: session.runtime,
          intervals: intervals.flatMap((interval) => {
            const start = Date.parse(interval.from),
              end = interval.to === null ? null : Date.parse(interval.to);
            if (end !== null && (end < fromMs || (end === fromMs && start < fromMs))) return [];
            return [{ ...interval, from: new Date(Math.max(start, fromMs)).toISOString() }];
          }),
        },
      ];
    });
  return { from: new Date(fromMs).toISOString(), to: new Date(now).toISOString(), sessions: lanes };
}

/** Reads merge facts without running gates, queuing a merge or updating either repository. */
export async function sessionPreflight(
  ctx: ControlContext,
  p: Principal,
  sessionId: string,
): Promise<SessionPreflight> {
  const started = ctx.store.must<Session>('sessions', sessionId);
  projectAccess(ctx, p, started.project_id, 'project.read');
  requireThat(started.workspace_id, 'invalid_state', 'Session has no worktree');
  refuseAdopted(ctx, started, NO_MERGE_GATE);
  const workspace = ctx.store.must<Workspace>('workspaces', started.workspace_id),
    source = workspace.source ?? workspace.path,
    base = sessionBase(started, workspace);
  const approvals = ctx.store
    .list<Approval>('approvals')
    .filter((approval) => approval.session_id === sessionId);
  // A read from before the session's last activity may not show the commit that activity made.
  const activity = sessionActivity(ctx, started.project_id, approvals).get(sessionId)?.at ?? 0;
  if (started.in_place) await observeFolder(ctx, started, 'read');
  const [worktree, sourceStatus] = await Promise.all([
    readMergeWorktree(ctx, started, workspace, activity),
    readStatus(source, SOURCE_STATUS, workspace.id, activity),
  ]);
  requireThat(worktree, 'workspace_read_failed', 'Worktree status could not be read');
  const sourceState = sourceStateOf(sourceStatus);
  requireThat(sourceState, 'workspace_read_failed', 'Source repository status could not be read');
  const { branch: targetBranch, clean: sourceClean } = sourceState;
  // The merge commits these files first, so the commit it merges and gates is not made yet.
  const owned = started.in_place ? folderWork(ctx, started.id) : undefined;
  const committing =
    !worktree.clean &&
    commitsOnLand(ctx, started) &&
    (!owned || worktree.dirtyPaths.some((name) => owned.paths.has(name)));
  const ranges = worktree.folderRanges ?? [{ from_sha: base!, to_sha: worktree.head }];
  const [history, edited, untracked, merge] = await Promise.all([
    Promise.all(
      ranges.map(async (range) => {
        const [count, files] = await Promise.all([
          runGit(
            workspace.path,
            [
              'rev-list',
              '--count',
              ...(owned && !range.include_merged ? ['--first-parent'] : []),
              `${range.from_sha}..${range.to_sha}`,
            ],
            undefined,
            true,
          ),
          runGit(
            workspace.path,
            ['diff', '--name-only', '-z', range.from_sha, range.to_sha],
            undefined,
            true,
          ),
        ]);
        return { count, files };
      }),
    ),
    committing && !owned
      ? runGit(workspace.path, ['diff', '--name-only', '-z', 'HEAD', '--'], undefined, true)
      : undefined,
    committing && !owned
      ? globalExcludes().then((excludes) =>
          runGit(workspace.path, [...excludes, ...UNTRACKED], undefined, true),
        )
      : undefined,
    // A session in the project folder lands on the branch it works on, so nothing can conflict.
    targetBranch !== null && !started.in_place && !committing
      ? mergePreview(source, `refs/heads/${targetBranch}`, worktree.head)
      : undefined,
  ]);
  requireThat(
    [...history.flatMap((row) => [row.count, row.files]), edited, untracked].every(
      (read) => !read || read.exit_code === 0,
    ),
    'workspace_read_failed',
    'Worktree changes could not be read',
  );
  // The session may have moved while Git ran.
  const session = ctx.store.must<Session>('sessions', sessionId),
    commands = gateCommands(
      ctx,
      ctx.store.must<Project>('projects', session.project_id),
      workspace,
      session,
    ),
    checked = ctx.store
      .kindEvents(session.project_id, ['session.gate_checked'])
      .findLast((event) => event.aggregate_id === session.id),
    payload = checked?.payload as
      | {
          commit: string;
          check_spec_hash: string;
          results: NonNullable<LandingItem['gate_results']>;
        }
      | undefined;
  let conflicts: SessionPreflight['conflicts'] = { state: started.in_place ? 'none' : 'unknown' };
  if (merge && merge.exit_code !== 129) {
    requireThat(
      merge.exit_code === 0 || merge.exit_code === 1,
      'workspace_read_failed',
      'Merge conflicts could not be read',
    );
    const paths = merge.stdout.toString().split('\0\0')[0]!.split('\0').slice(1, 51);
    conflicts = merge.exit_code === 0 ? { state: 'none' } : { state: 'conflicts', files: paths };
  }
  const openComments = ctx.store
    .list<SessionComment>('session_comments')
    .filter((comment) => comment.session_id === session.id && comment.state === 'open').length;
  const blockedReason = mergeBlockedReason(ctx, session, {
    worktree: () => worktree,
    source: () => sourceState,
  });
  return {
    target_branch: targetBranch,
    source_root: source,
    commit_count: history.reduce((sum, row) => sum + Number(row.count.stdout.toString()), 0),
    files_changed: new Set([
      ...[...history.map((row) => row.files), edited, untracked].flatMap((read) =>
        read ? read.stdout.toString().split('\0').filter(Boolean) : [],
      ),
      ...(committing && owned ? worktree.dirtyPaths.filter((path) => owned.paths.has(path)) : []),
    ]).size,
    worktree_clean: worktree.clean,
    source_clean: sourceClean,
    conflicts,
    gate: {
      configured_total: commands?.length ?? 0,
      last: !payload
        ? 'none'
        : committing ||
            payload.commit !== worktree.head ||
            payload.check_spec_hash !== hash(commands)
          ? 'stale'
          : payload.results.some(gateFailed)
            ? 'failed'
            : 'passed',
    },
    ...(openComments ? { open_comments: openComments } : {}),
    can_merge: blockedReason === undefined,
    ...(blockedReason
      ? {
          blocked_reason: blockedReason.code,
          ...(blockedReason.code === 'shared_paths' && { blocked_message: blockedReason.message }),
        }
      : {}),
  };
}

/** Tool call counts in 5-minute buckets of the last hour for the session. */
export function sessionToolActivity(
  ctx: ControlContext,
  p: Principal,
  sessionId: string,
): ProtocolSessionActivity {
  const session = ctx.store.must<Session>('sessions', sessionId);
  projectAccess(ctx, p, session.project_id, 'project.read');
  const now = ctx.store.now();
  const fromMs = now - 12 * 300_000;
  const tools_completed = new Array(12).fill(0);
  // agentEvent records agent.* events under the session.
  for (const event of ctx.store.kindEvents(session.project_id, ['agent.tool.completed'])) {
    if (event.aggregate_id !== sessionId) continue;
    if (event.created_at < fromMs || event.created_at > now) continue;
    const index = Math.min(11, Math.floor((event.created_at - fromMs) / 300_000));
    tools_completed[index]++;
  }
  return {
    bucket_ms: 300000,
    from: new Date(fromMs).toISOString(),
    tools_completed,
  };
}

/** Runs a queued merge off the dispatch loop; its job stays pending until a result commits. */
export function mergeSession(ctx: ControlContext, sessionId: string, jobId: string): void {
  let running = merges.get(ctx);
  if (!running) merges.set(ctx, (running = new Set()));
  if (ctx.closing || running.has(jobId)) return;
  const session = ctx.store.get<Session>('sessions', sessionId),
    workspace = session?.workspace_id
      ? ctx.store.get<Workspace>('workspaces', session.workspace_id)
      : undefined;
  if (!session || !workspace) {
    // A session or worktree retired or deleted with its merge still queued has nothing to merge.
    ctx.store.transaction(() => {
      if (session) recordSessionLanding(ctx, session, 'blocked', 'workspace_missing');
      ctx.store.event(
        'session.merge_dropped',
        session ?? { id: sessionId, revision: 0 },
        session?.project_id ?? '',
        { reason: session ? 'workspace_missing' : 'session_missing' },
      );
      ctx.store.mark(jobId, 'done');
    });
    return;
  }
  running.add(jobId);
  void afterSourceLandings(ctx, workspace.source ?? workspace.path, () =>
    completeMerge(ctx, sessionId, jobId).finally(() => running.delete(jobId)),
  );
}

/** Tells a conductor how the merge of its own work ended, or the conductor that spawned the session. */
function notifyMergeWatcher(
  ctx: ControlContext,
  session: Session,
  outcome: string,
  cause: string,
): void {
  const watcher = session.conductor ? session.id : session.spawned_by?.session_id;
  if (watcher)
    notifySession(
      ctx,
      watcher,
      `[${outcome.startsWith('landed ') ? 'landed' : 'blocked'}] [Pantheon] Session ${session.title ? `"${session.title}" ` : ''}(${session.id}) ${outcome}.`,
      cause,
    );
}

async function completeMerge(ctx: ControlContext, sessionId: string, jobId: string): Promise<void> {
  const session = ctx.store.must<Session>('sessions', sessionId);
  if (session.outcome || session.merge?.state !== 'running') {
    ctx.store.mark(jobId, 'done');
    return;
  }
  const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id!);
  const saved = session.merge.landing;
  let alreadyLanded = saved?.stage === 'fast_forwarded';
  if (session.merge.cancel_requested && saved?.stage === 'gated') {
    // A crash can happen after git moved the branch and before the receipt was saved.
    const landed = await runGit(
      workspace.source ?? workspace.path,
      ['merge-base', '--is-ancestor', saved.candidate, `refs/heads/${saved.branch}`],
      undefined,
      true,
    );
    if (landed.exit_code !== 0 && landed.exit_code !== 1) return;
    alreadyLanded = landed.exit_code === 0;
  }
  if (session.merge.cancel_requested && !alreadyLanded) {
    ctx.store.transaction(() => {
      const current = ctx.store.must<Session>('sessions', session.id);
      const next = ctx.store.update(
        'sessions',
        { ...current, merge: { state: 'blocked' as const, reason: 'cancelled' } },
        current.revision,
      );
      recordSessionLanding(ctx, next, 'blocked', 'cancelled');
      ctx.store.event('session.merge_cancelled', next, next.project_id, { reason: 'cancelled' });
      ctx.store.mark(jobId, 'done');
    });
    return;
  }
  const head = await runGit(
    workspace.path,
    ['rev-parse', '--verify', 'HEAD^{commit}'],
    undefined,
    true,
  );
  const headSha = head.exit_code === 0 ? head.stdout.toString().trim() : undefined;
  const gateNow = () =>
    gateCommands(
      ctx,
      ctx.store.must<Project>('projects', session.project_id),
      workspace,
      ctx.store.must<Session>('sessions', session.id),
    );
  const commands = gateNow(),
    owner: LandingOwner = sessionOwner(ctx, session);
  const saveProgress = (landing: LandingProgress) =>
    ctx.store.transaction(() => {
      const current = ctx.store.must<Session>('sessions', session.id);
      ctx.store.update(
        'sessions',
        { ...current, merge: { ...current.merge!, landing } },
        current.revision,
      );
    });
  // Once the source moved, a rerun only writes the receipt.
  const item: LandingItem | undefined =
    alreadyLanded && saved
      ? {
          workspace_id: workspace.id,
          source: workspace.source ?? workspace.path,
          state: 'landed',
          branch: saved.branch,
          from_sha: saved.from_sha,
          to_sha: saved.candidate,
        }
      : await landWorkspace(
          ctx,
          {
            ...owner,
            allowGateChange: session.merge.allow_gate_change,
            allowedGateFiles: session.allowed_gate_files,
            // A gate changed meanwhile does not decide this merge; the session's next turn merges on it.
            cancelled: () => owner.cancelled() || gateArgv(gateNow()) !== gateArgv(commands),
            progress: { saved, save: saveProgress },
          },
          workspace,
          headSha,
          commands,
        );
  if (!item) return;
  if (ctx.store.must<Session>('sessions', session.id).outcome) {
    // A discard while the merge held the worktree could not remove it then.
    ctx.store.transaction(() => {
      ctx.store.enqueue('workspace.remove', { workspace_id: workspace.id, reason: 'discarded' });
      ctx.store.mark(jobId, 'done');
    });
    return;
  }
  if (item.state === 'landed') {
    if (saved?.stage !== 'fast_forwarded')
      saveProgress({
        stage: 'fast_forwarded',
        candidate: item.to_sha!,
        branch: item.branch!,
        from_sha: item.from_sha!,
      });
    ctx.failpoint('after_fast_forward_before_receipt');
    // The pending job lands again as a no-op and retries the close.
    if (!session.conductor && !(await closeNativeProcesses(ctx, session.id))) return;
    const changed = item.from_sha !== item.to_sha;
    const [numstat, commits] = await Promise.all([
      runGit(
        item.source,
        ['diff', '--numstat', '-z', item.from_sha!, item.to_sha!],
        undefined,
        true,
        { max_buffer: 4 * PATCH_BOUND, timeout_ms: TIME_BOUND },
      ),
      changed ? listLandedCommits(item.source, item.from_sha!, item.to_sha!) : [],
    ]);
    const files = numstat.exit_code === 0 ? numstatFiles(numstat.stdout) : [];
    ctx.store.transaction(() => {
      const current = ctx.store.must<Session>('sessions', session.id);
      // A conductor stays open in its worktree at the landed commit.
      const next = ctx.store.update(
        'sessions',
        current.conductor
          ? { ...current, merge: undefined, allowed_gate_files: undefined }
          : { ...current, state: 'closed' as const, outcome: 'merged' as const, merge: undefined },
        current.revision,
      );
      recordSessionLanding(
        ctx,
        next,
        changed ? 'landed' : 'no_changes',
        null,
        changed ? item.to_sha! : null,
        commits,
      );
      ctx.store.event('session.merged', next, next.project_id, {
        branch: item.branch,
        source: item.source,
        from_sha: item.from_sha,
        to_sha: item.to_sha,
        ...(headSha ? { head_sha: headSha } : {}),
        files: files.length,
        additions: files.reduce((sum, file) => sum + (file.additions ?? 0), 0),
        deletions: files.reduce((sum, file) => sum + (file.deletions ?? 0), 0),
      });
      // A run resumed after a restart landed on the results its earlier run saved.
      recordGateBaseline(
        ctx,
        next,
        next.project_id,
        item.source,
        item.branch!,
        item.gate_results ?? sessionGateResults(ctx, next.project_id, next.id, item.to_sha!),
        commands,
      );
      if (current.conductor) {
        const landed = ctx.store.must<Workspace>('workspaces', workspace.id);
        ctx.store.update('workspaces', { ...landed, base_sha: item.to_sha! }, landed.revision);
      } else {
        unsnooze(ctx, session.id, 'session_ended');
        if (readUserConfig(ctx.userConfigDir).auto_archive_merged) archiveSession(ctx, session.id);
        ctx.store.enqueue('workspace.remove', { workspace_id: workspace.id, reason: 'merged' });
      }
      notifyMergeWatcher(ctx, next, `landed on ${item.branch} at ${item.to_sha}`, jobId);
      ctx.store.mark(jobId, 'done');
    });
    forgetWorktreeReads(workspace.id);
    return;
  }
  const gate = item.gate_results?.find(gateFailed),
    // The tail of the output, so the session that reads it need not rerun the command.
    tail = gate?.output.trimEnd().split('\n').slice(-20).join('\n').slice(-1500),
    { conflicts, conflict_commits, allowed_gate_files } = item as {
      conflicts?: string[];
      conflict_commits?: string[];
      allowed_gate_files?: Record<string, string>;
    };
  ctx.store.transaction(() => {
    const current = ctx.store.must<Session>('sessions', session.id),
      reason = item.reason ?? item.state;
    const next = ctx.store.update(
      'sessions',
      {
        ...current,
        ...(allowed_gate_files ? { allowed_gate_files } : {}),
        merge: {
          state: 'blocked' as const,
          reason,
          ...(conflicts ? { conflicts } : {}),
          ...(conflict_commits ? { conflict_commits } : {}),
          ...(gate
            ? {
                gate: {
                  name: gate.name,
                  output: gate.output,
                  ...(gate.tests ? { tests: gate.tests } : {}),
                },
              }
            : {}),
          ...(gate?.failure_class ? { failure_class: gate.failure_class } : {}),
        },
      },
      current.revision,
    );
    recordSessionLanding(ctx, next, item.state, reason);
    ctx.store.event(
      item.reason === 'cancelled' ? 'session.merge_cancelled' : 'session.merge_blocked',
      next,
      next.project_id,
      next.merge,
    );
    if (item.reason !== 'cancelled') {
      unsnooze(ctx, session.id, 'merge_blocked');
      notifyMergeWatcher(
        ctx,
        next,
        `did not land: ${reason}${
          gate
            ? `; the gate command "${gate.name}" failed${
                gate.exit_code !== null ? ` with exit code ${gate.exit_code}` : ''
              }${tail ? `, its output ending:\n${tail}\n` : ''}`
            : ''
        }`,
        jobId,
      );
    }
    ctx.store.mark(jobId, 'done');
  });
}

type WorktreeState = {
  clean: boolean;
  head: string;
  unmerged: boolean;
  dirtyPaths: string[];
  gitDir?: string;
  folderRanges?: CommitRange[];
};
type SourceState = { branch: string | null; clean: boolean };

/**
 * Whether the worktree has no uncommitted or untracked files, its HEAD, and whether its index has
 * unresolved conflicts; null when Git cannot read them.
 */
function worktreeStateOf(status: GitResult): WorktreeState | null {
  const current = branchStatus(status);
  // A branch without commits has no HEAD commit.
  if (!current || current.head === '(initial)') return null;
  return {
    clean: current.uncommitted === 0,
    head: current.head,
    unmerged: current.unmerged > 0,
    dirtyPaths: current.dirtyPaths,
  };
}

const HEAD_COMMIT = ['rev-parse', '--verify', 'HEAD^{commit}'],
  SOURCE_STATUS = [...BRANCH_STATUS, '--untracked-files=no'];

const headOf = (head: GitResult) => (head.exit_code === 0 ? head.stdout.toString().trim() : null);

/** The source repository's checked-out branch, null when HEAD is detached, and whether its tracked files are unedited. */
function sourceStateOf(status: GitResult): SourceState | null {
  const current = branchStatus(status);
  return current && { branch: current.branch, clean: current.uncommitted === 0 };
}

/** Reads of the repository states a merge admits on, undefined when the state is not known. */
interface MergeReads {
  worktree: (workspace: Workspace) => WorktreeState | undefined;
  source: (workspace: Workspace) => SourceState | undefined;
}

async function readMergeWorktree(
  ctx: ControlContext,
  session: Session,
  workspace: Workspace,
  activity?: number,
) {
  const inPlace = workspace.kind === 'in_place';
  const status = await readStatus(
    workspace.path,
    await worktreeStatusArgs(inPlace),
    workspace.id,
    activity,
  );
  const worktree = worktreeStateOf(status);
  if (inPlace && worktree) {
    worktree.gitDir = (await git(workspace.path, ['rev-parse', '--absolute-git-dir'])).trim();
    worktree.folderRanges = await reachableFolderRanges(
      workspace.path,
      folderWork(ctx, session.id).ranges,
      worktree.head,
    );
    if (!worktree.clean) {
      const untracked = status.stdout
        .toString()
        .split('\0')
        .filter((record) => record.startsWith('? '))
        .map((record) => record.slice(2));
      worktree.dirtyPaths = await folderDirtyPaths(workspace.path, untracked);
    }
  }
  return worktree;
}

/** Reads both repository states a merge of the workspace admits on, at once and asynchronously. */
export async function readMergeStates(
  ctx: ControlContext,
  session: Session,
  workspace: Workspace,
): Promise<MergeReads> {
  const source = workspace.source ?? workspace.path;
  // Admission reads both afresh; later display reads share these runs.
  const [worktree, sourceState] = await Promise.all([
    readMergeWorktree(ctx, session, workspace, Infinity),
    readStatus(source, SOURCE_STATUS, workspace.id, Infinity).then(sourceStateOf),
  ]);
  return {
    worktree: () => {
      requireThat(worktree, 'workspace_read_failed', 'Worktree status could not be read');
      return worktree;
    },
    source: () => {
      requireThat(
        sourceState,
        'workspace_read_failed',
        'Source repository status could not be read',
      );
      return sourceState;
    },
  };
}

/** Knows no repository state, so admission stops where it would read one. */
const unreadMergeReads: MergeReads = {
  worktree: () => undefined,
  source: () => undefined,
};

const MERGE_READ_MS = 2000;

/** The last asynchronous read of a repository state; state is undefined until one completes. */
interface MergeStateRead<T> {
  at: number;
  state?: T | null;
  refresh?: Promise<boolean>;
}

/** The needs-you merge actions' reads, of sessions' worktrees by session id and of source repositories by path. */
const worktreeMergeReads = new Map<string, MergeStateRead<WorktreeState>>(),
  sourceMergeReads = new Map<string, MergeStateRead<SourceState>>();

const cachedMergeReads = (session: Session): MergeReads => ({
  worktree: () => worktreeMergeReads.get(session.id)?.state ?? undefined,
  source: (workspace) =>
    sourceMergeReads.get(workspace.source ?? workspace.path)?.state ?? undefined,
});

/** Reads key's state again unless it was read under MERGE_READ_MS ago or is being read; true when it moved. */
function refreshMergeState<T>(
  reads: Map<string, MergeStateRead<T>>,
  key: string,
  read: () => Promise<T | null>,
): Promise<boolean> {
  const known = reads.get(key);
  if (known?.refresh) return known.refresh;
  if (known && Date.now() - known.at < MERGE_READ_MS) return Promise.resolve(false);
  const refresh = read().then((state) => {
    reads.set(key, { at: Date.now(), state });
    return JSON.stringify(state) !== JSON.stringify(known?.state);
  });
  reads.set(key, { ...(known ?? { at: 0 }), refresh });
  return refresh;
}

/**
 * Reads asynchronously the repository states of the project's blocked merges, which needsYou shows
 * from this cache alone; emits workspace.repository_changed when a state moved.
 */
export function prefetchMergeReads(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
): Promise<void> {
  // needsYou serves only user and planner principals.
  if (p.role !== 'user' && p.role !== 'planner') return Promise.resolve();
  projectAccess(ctx, p, projectId, 'project.read');
  const reads = ctx.store
    .list<Session>('sessions')
    .filter(
      (session) =>
        session.project_id === projectId &&
        session.merge?.state === 'blocked' &&
        session.workspace_id,
    )
    .flatMap((session) => {
      const workspace = ctx.store.get<Workspace>('workspaces', session.workspace_id!);
      if (
        !workspace ||
        (workspace.kind === 'in_place' && !session.in_place) ||
        !workspaceReady(workspace)
      )
        return [];
      const source = workspace.source ?? workspace.path;
      return [
        refreshMergeState(worktreeMergeReads, session.id, () =>
          readMergeWorktree(ctx, session, workspace),
        ),
        refreshMergeState(sourceMergeReads, source, async () =>
          sourceStateOf(await readStatus(source, SOURCE_STATUS, workspace.id)),
        ),
      ];
    });
  const work: Promise<void> = Promise.all(reads)
    .then((moved) => {
      if (ctx.closing || !moved.includes(true)) return;
      // Clients read the needs-you items again only after an event.
      ctx.store.event(
        'workspace.repository_changed',
        ctx.store.must<Project>('projects', projectId),
        projectId,
        {},
      );
      ctx.changed();
    })
    .finally(() => ctx.completions.delete(work));
  ctx.completions.add(work);
  return work;
}

const MERGE_STATE_UNKNOWN = {
  code: 'workspace_read_failed',
  message: 'The repository states are not read yet',
};

const UNCOMMITTED = {
  code: 'uncommitted_changes',
  message: 'Commit or remove the uncommitted and untracked files first',
};

const UNRESOLVED = {
  code: 'unresolved_conflicts',
  message: 'Resolve the conflicted files in the worktree first',
};

/** The first admission block; a repository state read does not know blocks as unknown. */
function mergeBlockedReason(
  ctx: ControlContext,
  session: Session,
  read: Pick<MergeReads, 'worktree' | 'source'>,
  allowShared?: string[],
): { code: string; message: string; details?: Record<string, unknown> } | undefined {
  const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id!);
  if (workspace.kind === 'in_place' && !session.in_place)
    return { code: 'invalid_state', message: NO_MERGE_GATE };
  if (
    session.state === 'running' ||
    session.stop_pending ||
    session.merge?.state === 'running' ||
    runningGates(ctx).has(session.id)
  )
    return { code: 'resource_busy', message: 'Wait for the current turn, merge or gate run' };
  if (session.state !== 'open') return { code: 'invalid_state', message: 'Session is not open' };
  if (session.stop_requested)
    return { code: 'invalid_state', message: 'Session is being discarded' };
  if (!workspaceReady(workspace))
    return { code: 'invalid_state', message: 'Worktree is not ready' };
  const worktree = read.worktree(workspace);
  if (!worktree) return MERGE_STATE_UNKNOWN;
  // Committing them would record the files with their conflict markers as resolved.
  const operation = session.in_place && gitOperationInProgress(worktree.gitDir!);
  if (worktree.unmerged && (session.in_place || commitsOnMerge(ctx, session)))
    return operation
      ? {
          code: UNRESOLVED.code,
          message: `Resolve the conflicted files and finish the Git ${operation} before landing`,
        }
      : UNRESOLVED;
  if (session.in_place) {
    if (operation)
      return {
        code: 'invalid_state',
        message: `Finish the in-progress Git ${operation} before landing`,
      };
    return landBlockedReason(ctx, session, workspace, worktree, allowShared);
  }
  const { clean, head } = worktree;
  // Pantheon commits for a session the user opened when the user merges it; other session agents commit their own work.
  if (!clean && !commitsOnMerge(ctx, session)) return UNCOMMITTED;
  if (clean && head === workspace.base_sha)
    return { code: 'no_changes', message: 'The worktree has no commits to merge' };
  const source = read.source(workspace);
  if (!source) return MERGE_STATE_UNKNOWN;
  if (source.branch === null)
    return {
      code: 'source_detached',
      message: 'Check out a branch in the source repository first',
    };
  if (workspace.source_branch !== undefined && source.branch !== workspace.source_branch)
    return {
      code: 'target_branch_changed',
      message: `The source repository has ${source.branch} checked out, but the session started from ${workspace.source_branch}; check out ${workspace.source_branch} first`,
    };
  if (!source.clean)
    return {
      code: 'source_dirty',
      message: 'Commit or discard the edited tracked files in the source repository first',
    };
}

/**
 * Why a session opened in the project folder cannot land: landing commits uncommitted files first,
 * and a clean folder lands only commits past its base the gates passed on.
 */
function landBlockedReason(
  ctx: ControlContext,
  session: Session,
  workspace: Workspace,
  { clean, head, dirtyPaths, folderRanges }: WorktreeState,
  allowShared?: string[],
) {
  const work = folderWork(ctx, session.id);
  const committing = !clean && dirtyPaths.some((path) => work.paths.has(path));
  if (!committing && !folderRanges?.length)
    return { code: 'no_changes', message: 'The session has no commits to land' };
  const shared = sharedFolderPaths(ctx, session, work.paths, dirtyPaths, allowShared);
  if (shared) return shared;
  if (committing) return;
  const commands = gateCommands(
    ctx,
    ctx.store.must<Project>('projects', session.project_id),
    workspace,
    session,
  );
  if (!commands?.length) return;
  const checked = ctx.store
    .kindEvents(session.project_id, ['session.gate_checked'])
    .findLast((event) => event.aggregate_id === session.id)?.payload as
    | { commit: string; check_spec_hash: string; results: NonNullable<LandingItem['gate_results']> }
    | undefined;
  if (
    !checked ||
    checked.commit !== head ||
    checked.check_spec_hash !== hash(commands) ||
    checked.results.some(gateFailed)
  )
    return {
      code: 'gate_required',
      message: 'Run the gates on the current commit and let them pass first',
    };
}

/**
 * Preconditions shared by merge admission and the needs-you retry action; cached reads only the
 * repository states prefetchMergeReads last read, and given reads are states read already.
 */
export function requireMergeReady(
  ctx: ControlContext,
  session: Session,
  cached: true | MergeReads = unreadMergeReads,
  allowShared?: string[],
): void {
  const reads = cached === true ? cachedMergeReads(session) : cached;
  const blocked = mergeBlockedReason(ctx, session, reads, allowShared);
  if (blocked) throw new DomainError(blocked.code, blocked.message, blocked.details);
}

/**
 * Queues the merge of an open, clean worktree with commits; without a cause it was started
 * automatically; reads are the repository states read already.
 */
export function admitMerge(
  ctx: ControlContext,
  session: Session,
  cause: string | undefined,
  reason: string | undefined,
  reads: MergeReads,
  allowGateChange?: boolean,
): Session {
  requireMergeReady(ctx, session, reads);
  // Only prepareMerge commits first, so any other merge of uncommitted files would leave them behind.
  const worktree = reads.worktree(ctx.store.must<Workspace>('workspaces', session.workspace_id!));
  requireThat(session.in_place || worktree!.clean, UNCOMMITTED.code, UNCOMMITTED.message);
  requireThat(
    workflowPolicy(ctx, session.project_id).gate_runner !== 'session' || !onDevice(session),
    'unsupported_capability',
    'Remote session gates cannot return bounded command exit codes',
  );
  const next = ctx.store.update(
    'sessions',
    {
      ...session,
      gate_run: undefined,
      merge: {
        state: 'running' as const,
        ...(allowGateChange ? { allow_gate_change: true } : {}),
      },
    },
    session.revision,
  );
  ctx.store.event(
    'session.merge_started',
    next,
    next.project_id,
    { ...(cause ? {} : { auto: true }), ...(reason ? { reason } : {}) },
    cause,
  );
  ctx.store.enqueue('session.merge', { session_id: session.id });
  return next;
}

/** session.gates.run's checks before git. */
function gateRunRequest(ctx: ControlContext, p: Principal, c: Command) {
  requireThat(p.role === 'user', 'permission_denied', 'Only user can run the session gates');
  const cause = c.command_id,
    input = inputSchemas['session.gates.run'].parse(c.input),
    session = ctx.store.must<Session>('sessions', input.session_id);
  projectAccess(ctx, p, session.project_id, c.type);
  requireThat(
    session.workspace_id && !session.outcome,
    'invalid_state',
    'Only an unfinished worktree session can run its gates',
  );
  refuseAdopted(ctx, session, NO_MERGE_GATE);
  revision(ctx, c, session);
  requireThat(session.merge?.state !== 'running', 'invalid_state', 'Session is being merged');
  const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id);
  requireThat(workspaceReady(workspace), 'invalid_state', 'Worktree is not ready');
  const configured = gateCommands(
    ctx,
    ctx.store.must<Project>('projects', session.project_id),
    workspace,
    session,
  );
  requireThat(configured?.length, 'invalid_state', 'No gate or acceptance commands are configured');
  const inWorktree = workflowPolicy(ctx, session.project_id).gate_runner === 'session';
  requireThat(
    !inWorktree || !onDevice(session),
    'unsupported_capability',
    'Remote session gates cannot return bounded command exit codes',
  );
  // A turn's edits in the live worktree would fail the gate command that ran beside them.
  requireThat(
    !inWorktree || (session.state !== 'running' && !nativeTurnActive(ctx, session)),
    'invalid_state',
    'Run the session gates between turns',
  );
  const running = runningGates(ctx);
  requireThat(
    !running.has(session.id) && !gateOperationActive(session),
    'resource_busy',
    'The session gates are already running',
  );
  return { cause, input, session, workspace, configured, running };
}

/** The worktree HEAD a gate run checks, and for a retry whether the worktree is clean. */
type GateRunHead = { head: string; clean?: boolean } | null;

/** Reads HEAD outside the transaction; a retry reads it with the status that tells it is clean. */
function prepareGateRun(ctx: ControlContext, p: Principal, c: Command): Promise<Handler> {
  const { input, workspace } = gateRunRequest(ctx, p, c);
  const read: Promise<GateRunHead> = input.only_failed
    ? worktreeStatusArgs()
        .then((args) => runGit(workspace.path, args, undefined, true))
        .then(worktreeStateOf)
    : runGit(workspace.path, HEAD_COMMIT, undefined, true).then((result) => {
        const head = headOf(result);
        return head === null ? null : { head };
      });
  return read.then((worktree) => (ctx, p, c) => runSessionGates(ctx, p, c, worktree));
}

function runSessionGates(
  ctx: ControlContext,
  p: Principal,
  c: Command,
  worktree: GateRunHead,
): Session {
  const { cause, input, session, workspace, configured, running } = gateRunRequest(ctx, p, c);
  requireThat(worktree, 'workspace_read_failed', 'Worktree HEAD could not be read');
  let commands = configured;
  let previous: NonNullable<LandingItem['gate_results']> = [];
  if (input.only_failed) {
    const events = ctx.store
      .kindEvents(session.project_id, ['session.gate_started', 'session.gate_checked'])
      .filter((event) => event.aggregate_id === session.id);
    const checked = events.findLast((event) => event.kind === 'session.gate_checked');
    requireThat(checked, 'gate_retry_unavailable', 'No previous gate run to retry');
    const payload = checked.payload as { commit: string; results: typeof previous };
    requireThat(
      payload.commit === worktree.head && worktree.clean,
      'gate_retry_unavailable',
      'Retrying failed gates requires the same HEAD and a clean worktree',
    );
    requireThat(
      payload.results.some(gateFailed),
      'gate_retry_unavailable',
      'The previous gate run has no failed steps',
    );
    const previousChecked = events.findLast(
      (event) => event.kind === 'session.gate_checked' && event.sequence < checked.sequence,
    );
    const started = events.findLast(
      (event) =>
        event.kind === 'session.gate_started' &&
        event.sequence < checked.sequence &&
        event.sequence > (previousChecked?.sequence ?? 0),
    );
    commands =
      (started?.payload as { commands?: typeof commands } | undefined)?.commands ?? commands;
    previous = payload.results;
  }
  const runId = id();
  const next = ctx.store.update(
    'sessions',
    {
      ...session,
      gate_run: { id: runId, state: 'running' as const, started_at: ctx.store.now() },
    },
    session.revision,
  );
  ctx.store.event(
    'session.gate_run_requested',
    next,
    next.project_id,
    { run_id: runId, commands },
    cause,
  );
  running.add(session.id);
  const committed = afterCommit(ctx);
  let passed = false;
  const completion = Promise.resolve()
    .then(() =>
      committed()
        ? checkGates(
            ctx,
            sessionOwner(ctx, next, runId),
            workspace,
            workspace.source ?? workspace.path,
            commands,
            worktree.head,
            previous,
          )
        : undefined,
    )
    .then((results) => {
      if (committed()) finishGateRun(ctx, session.id, runId);
      passed = !!results?.length && !results.some(gateFailed);
    })
    .catch((error: unknown) => {
      if (committed()) finishGateRun(ctx, session.id, runId, error);
    })
    .finally(() => {
      running.delete(session.id);
      if (passed && committed() && !ctx.closing)
        retryMergeAfterGates(ctx, session.id, worktree.head, c.command_id);
      ctx.completions.delete(completion);
      if (!ctx.closing) ctx.changed();
    });
  ctx.completions.add(completion);
  return next;
}

/** The merge_started reason of a merge retried after a gate run passed. */
const GATES_PASSED = 'gates_passed';

/**
 * After a user's gate run passed on commit, merges again once the session whose merge a failed gate
 * blocked on that same commit, with the checks of a user merge; a blocked retry is not retried.
 */
function retryMergeAfterGates(
  ctx: ControlContext,
  sessionId: string,
  commit: string,
  cause: string,
): void {
  const blocked = () => {
    const session = ctx.store.must<Session>('sessions', sessionId);
    if (
      session.merge?.state !== 'blocked' ||
      session.merge.reason !== 'gate_failed' ||
      session.archived_at
    )
      return;
    const events = ctx.store
      .kindEvents(session.project_id, ['session.merge_started', 'session.gate_checked'])
      .filter((event) => event.aggregate_id === sessionId);
    const started = events.findLast((event) => event.kind === 'session.merge_started')?.payload as
      { auto?: boolean; reason?: string } | undefined;
    // The merge's own gate runs carry no run id.
    const failed = events.findLast(
      (event) =>
        event.kind === 'session.gate_checked' && !(event.payload as { run_id?: string }).run_id,
    )?.payload as { commit: string } | undefined;
    if (!started || started.reason === GATES_PASSED || failed?.commit !== commit) return;
    return { session, auto: started.auto === true };
  };
  const found = blocked();
  if (!found) return;
  const workspace = ctx.store.must<Workspace>('workspaces', found.session.workspace_id!);
  const work: Promise<void> = readMergeStates(ctx, found.session, workspace)
    .then((reads) => {
      if (ctx.closing) return;
      try {
        ctx.store.transaction(() => {
          const again = blocked();
          if (!again || reads.worktree(workspace)?.head !== commit) return;
          admitMerge(ctx, again.session, again.auto ? undefined : cause, GATES_PASSED, reads);
        });
      } catch (error) {
        // A session no longer ready to merge keeps its blocked merge.
        if (!(error instanceof DomainError)) throw error;
      }
      ctx.changed();
    })
    .catch((error: unknown) => ctx.diagnostic(error))
    .finally(() => ctx.completions.delete(work));
  ctx.completions.add(work);
}

/** The session a session.merge queues, checked without git, and the admission that queues it. */
type MergeRequest = { session: Session; admit: (reads: MergeReads) => Session };

function mergeRequest(ctx: ControlContext, p: Principal, c: Command): MergeRequest {
  const input = c.input as ReturnType<(typeof inputSchemas)['session.merge']['parse']>;
  requireThat(
    p.role === 'user' && (!input.allow_shared_paths || !p.session_id),
    'permission_denied',
    'Only user can merge a session',
  );
  requireThat(input.session_id, 'invalid_request', 'Name the session to merge');
  const cause = c.command_id,
    session = ctx.store.must<Session>('sessions', input.session_id);
  projectAccess(ctx, p, session.project_id, c.type);
  requireThat(
    session.workspace_id && !session.outcome,
    'invalid_state',
    'Only an unfinished worktree session can be merged',
  );
  refuseAdopted(ctx, session, NO_MERGE_GATE);
  revision(ctx, c, session);
  return {
    session,
    admit: (reads) => admitMerge(ctx, session, cause, undefined, reads, input.allow_gate_change),
  };
}

/** Refuses at once what the store refuses, then reads the repository states outside the transaction. */
function prepareMerge(ctx: ControlContext, p: Principal, c: Command): Promise<Handler> {
  return prepareRequestedMerge(ctx, c, (ctx) => mergeRequest(ctx, p, c));
}

/**
 * conductor.ready's merge of the conductor's own session or of a session it spawned, refused and
 * admitted as the user's merge is; c's expected revision is the session's.
 */
export function prepareReadyMerge(
  ctx: ControlContext,
  c: Command,
  sessionId: string,
): Promise<(ctx: ControlContext) => Session> {
  return prepareRequestedMerge(ctx, c, (ctx) => {
    const session = ctx.store.must<Session>('sessions', sessionId);
    requireThat(
      session.workspace_id && !session.outcome,
      'invalid_state',
      'Only an unfinished worktree session can be merged',
    );
    refuseAdopted(ctx, session, NO_MERGE_GATE);
    // A review can end with blocking findings between the declaration and this merge.
    requireNoBlockingReview(ctx, session.id);
    return {
      session,
      admit: (reads) => admitMerge(ctx, session, c.command_id, undefined, reads),
    };
  });
}

/** prepareMerge of the session request checks; request checks it again in the admitting transaction. */
function prepareRequestedMerge(
  ctx: ControlContext,
  c: Command,
  request: (ctx: ControlContext) => MergeRequest,
): Promise<(ctx: ControlContext) => Session> {
  const { session } = request(ctx);
  requireThat(!mergesPreparing(ctx).has(session.id), 'invalid_state', 'Session is being merged');
  const blocked = mergeBlockedReason(ctx, session, unreadMergeReads);
  if (blocked && blocked !== MERGE_STATE_UNKNOWN)
    throw new DomainError(blocked.code, blocked.message);
  const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id!);
  if (session.in_place) {
    const preparing = mergesPreparing(ctx);
    preparing.add(session.id);
    return prepareLand(ctx, c, session, workspace, request).finally(() =>
      preparing.delete(session.id),
    );
  }
  return readMergeStates(ctx, session, workspace).then(async (reads) => {
    if (commitsOnMerge(ctx, session) && !reads.worktree(workspace)?.clean) {
      requireMergeReady(ctx, ctx.store.must<Session>('sessions', session.id), reads);
      // The merge's gates then check the new commit.
      const worktree = await commitHolding(ctx, c, session, workspace);
      reads = { ...reads, worktree: () => worktree };
    }
    return (ctx) => request(ctx).admit(reads);
  });
}

/**
 * Commits the session's uncommitted files while it takes no turn or other merge, if the command's
 * revision is still the session's.
 */
async function commitHolding(
  ctx: ControlContext,
  c: Command,
  session: Session,
  workspace: Workspace,
): Promise<WorktreeState> {
  const preparing = mergesPreparing(ctx);
  revision(ctx, c, ctx.store.must<Session>('sessions', session.id));
  requireThat(!preparing.has(session.id), 'invalid_state', 'Session is being merged');
  preparing.add(session.id);
  try {
    return await commitUncommitted(session, workspace);
  } finally {
    preparing.delete(session.id);
  }
}

/**
 * Commits the workspace's uncommitted and untracked files under the session title, unless adding
 * them stages nothing; its state after. A failed commit puts the index back as it was.
 */
async function commitUncommitted(session: Session, workspace: Workspace): Promise<WorktreeState> {
  try {
    const tree = await runGit(workspace.path, ['write-tree'], undefined, true);
    requireThat(
      tree.exit_code === 0,
      'commit_failed',
      tree.stderr.toString() || 'git write-tree failed',
    );
    const added = await userGit(workspace.path, ['add', '--all']);
    requireThat(added.ok, 'commit_failed', added.output || 'git add failed');
    const staged = await runGit(
      workspace.path,
      ['diff', '--cached', '--quiet', ...DIFF_OPTIONS, 'HEAD', '--'],
      undefined,
      true,
    );
    if (staged.exit_code !== 0) {
      const committed = await userGit(workspace.path, [
        'commit',
        '--quiet',
        '-m',
        session.title || 'Pantheon session',
      ]);
      if (!committed.ok) {
        await runGit(workspace.path, ['read-tree', tree.stdout.toString().trim()], undefined, true);
        throw new DomainError('commit_failed', committed.output || 'git commit failed');
      }
    }
    const state = worktreeStateOf(
      await runGit(workspace.path, await worktreeStatusArgs(), undefined, true),
    );
    requireThat(state, 'workspace_read_failed', 'Worktree status could not be read');
    return state;
  } finally {
    forgetWorktreeReads(workspace.id);
  }
}

/**
 * Lands a session opened in the project folder on its current branch without moving it: commits
 * the uncommitted files under the session title first, which moves HEAD off the commit the gates
 * passed on, so with gate commands that land stops until the gates pass on the new commit.
 */
async function prepareLand(
  ctx: ControlContext,
  c: Command,
  session: Session,
  workspace: Workspace,
  request: (ctx: ControlContext) => MergeRequest,
): Promise<(ctx: ControlContext) => Session> {
  const input =
    c.type === 'session.merge'
      ? (c.input as ReturnType<(typeof inputSchemas)['session.merge']['parse']>)
      : undefined;
  const allowShared = input?.allow_shared_paths;
  await observeFolder(ctx, session, 'read');
  let reads = await readMergeStates(ctx, session, workspace);
  const check = () => {
    request(ctx);
    requireMergeReady(ctx, ctx.store.must<Session>('sessions', session.id), reads, allowShared);
  };
  check();
  let worktree = reads.worktree(workspace)!;
  const work = folderWork(ctx, session.id);
  const dirty = worktree.dirtyPaths.filter((name) => work.paths.has(name));
  let committed: Awaited<ReturnType<typeof commitFolderWork>>;
  if (dirty.length) {
    try {
      committed = await commitFolderWork(ctx, workspace, session, dirty, check);
      reads = await readMergeStates(ctx, session, workspace);
    } finally {
      forgetWorktreeReads(workspace.id);
    }
  }
  const previousDirty = new Set(worktree.dirtyPaths);
  worktree = reads.worktree(workspace)!;
  const ranges = worktree.folderRanges!;
  const base = ranges[0]?.from_sha ?? session.in_place!.base_sha!;
  const tip = ranges.at(-1)?.to_sha ?? base;
  const project = ctx.store.must<Project>('projects', session.project_id),
    commands = gateCommands(ctx, project, workspace, session),
    gateRequired = !!committed && !!commands?.length,
    leftover =
      committed &&
      (committed.leftover || worktree.dirtyPaths.some((name) => !previousDirty.has(name)));
  const files: ReturnType<typeof numstatFiles> = [],
    commits: string[] = [];
  for (const range of ranges) {
    const [numstat, landed] = await Promise.all([
      runGit(
        workspace.path,
        ['diff', '--numstat', '-z', range.from_sha, range.to_sha],
        undefined,
        true,
      ),
      git(workspace.path, [
        'rev-list',
        ...(range.include_merged ? [] : ['--first-parent']),
        `${range.from_sha}..${range.to_sha}`,
        '--',
      ]),
    ]);
    if (numstat.exit_code === 0) files.push(...numstatFiles(numstat.stdout));
    commits.push(...landed.trim().split('\n').filter(Boolean));
  }
  // The gate runs on the actual checkout, including changes to gate files made outside these turns.
  const allowed = input?.allow_gate_change;
  const gateBase = session.in_place!.base_sha!;
  const changed = allowed
    ? undefined
    : await runGit(
        workspace.path,
        ['diff', '--name-only', '-z', '--no-renames', gateBase, worktree.head],
        undefined,
        true,
      );
  const unread =
    changed && changed.exit_code !== 0
      ? `git_failed: ${changed.stderr.toString().trim().split('\n')[0] || 'git diff failed'}`
      : undefined;
  const guarded =
    !changed || unread
      ? []
      : await changedGateFiles(
          project,
          workspace.source!,
          workspace.path,
          [gateBase, worktree.head],
          changed.stdout.toString().split('\0').filter(Boolean),
          commands,
        );
  return (ctx) => {
    const { session } = request(ctx);
    // A gate the user removed or turned off since that run no longer holds the landing.
    const results = sessionGateResults(ctx, session.project_id, session.id, worktree.head)?.filter(
      (gate) => commands?.some((command) => command.name === gate.name),
    );
    const dropped = allowed
      ? undefined
      : droppedTests(
          ctx,
          session.project_id,
          workspace.source!,
          reads.source(workspace)?.branch,
          results,
        );
    if (leftover || gateRequired || unread || guarded.length || dropped) {
      const merge = leftover
        ? { state: 'blocked' as const, reason: UNCOMMITTED.code }
        : gateRequired
          ? { state: 'blocked' as const, reason: 'gate_required' }
          : unread
            ? { state: 'blocked' as const, reason: unread }
            : guarded.length
              ? { state: 'blocked' as const, reason: 'gate_files_changed', conflicts: guarded }
              : { state: 'blocked' as const, reason: dropped! };
      const next = ctx.store.update('sessions', { ...session, merge }, session.revision);
      recordSessionLanding(ctx, next, 'blocked', merge.reason);
      ctx.store.event('session.merge_blocked', next, next.project_id, next.merge, c.command_id);
      unsnooze(ctx, session.id, 'merge_blocked', c.command_id);
      notifyMergeWatcher(ctx, next, `did not land: ${merge.reason}`, c.command_id);
      return next;
    }
    requireMergeReady(
      ctx,
      session,
      { ...reads, worktree: () => ({ ...worktree, clean: true }) },
      allowShared,
    );
    // A conductor stays open in the folder; the landed commit is the base of its next work.
    const next = ctx.store.update(
      'sessions',
      session.conductor
        ? {
            ...session,
            in_place: { ...session.in_place, base_sha: worktree.head },
            merge: undefined,
          }
        : { ...session, state: 'closed' as const, outcome: 'merged' as const, merge: undefined },
      session.revision,
    );
    recordSessionLanding(ctx, next, 'landed', null, worktree.head, commits);
    ctx.store.event(
      'session.merged',
      next,
      next.project_id,
      {
        branch: reads.source(workspace)!.branch,
        source: workspace.source,
        from_sha: base,
        to_sha: tip,
        ...(ranges.length > 1 || ranges[0]?.include_merged ? { segments: ranges } : {}),
        files: new Set(files.map((f) => f.path)).size,
        additions: files.reduce((sum, file) => sum + (file.additions ?? 0), 0),
        deletions: files.reduce((sum, file) => sum + (file.deletions ?? 0), 0),
        in_place: true,
      },
      c.command_id,
    );
    recordGateBaseline(
      ctx,
      next,
      next.project_id,
      workspace.source!,
      reads.source(workspace)!.branch!,
      results,
      commands,
    );
    if (session.conductor) {
      forgetWorktreeReads(workspace.id);
      notifyMergeWatcher(
        ctx,
        next,
        `landed on ${reads.source(workspace)!.branch} at ${worktree.head}`,
        c.command_id,
      );
      return next;
    }
    unsnooze(ctx, session.id, 'session_ended', c.command_id);
    if (readUserConfig(ctx.userConfigDir).auto_archive_merged)
      archiveSession(ctx, session.id, c.command_id);
    forgetWorktreeReads(workspace.id);
    // The idle native process closes once the session is recorded closed.
    const recorded = afterCommit(ctx);
    const closing: Promise<void> = Promise.resolve()
      .then(async () => {
        if (recorded()) await closeNativeProcesses(ctx, session.id);
      })
      .finally(() => ctx.completions.delete(closing));
    ctx.completions.add(closing);
    return next;
  };
}

/** After a ready session's last queued turn completes normally, merges it; see mergeReadyAfterTurn. */
export function autoMergeAfterTurn(ctx: ControlContext, sessionId: string): void {
  if (ctx.closing) return;
  let reading = autoMergeReads.get(ctx);
  if (!reading) autoMergeReads.set(ctx, (reading = new Set()));
  if (ctx.store.must<Session>('sessions', sessionId).ready)
    mergeReadyAfterTurn(ctx, sessionId, reading);
}

// The automatic merges after turns that still read their repository states.
const autoMergeReads = new WeakMap<ControlContext, Set<Promise<void>>>();

/** Waits for the automatic merges after turns to read their repository states and admit. */
export async function autoMergesRead(ctx: ControlContext): Promise<void> {
  await Promise.allSettled([...(autoMergeReads.get(ctx) ?? [])]);
}

/**
 * Merges a conductor's own work as the user's merge does once the turns queued behind the turn
 * that declared it ready have ended too; a declaring turn that did not complete only drops the
 * declaration. A refused merge is told to the conductor.
 */
function mergeReadyAfterTurn(
  ctx: ControlContext,
  sessionId: string,
  reading: Set<Promise<void>>,
): void {
  const ready = ctx.store.must<Session>('sessions', sessionId).ready!;
  const session = ctx.store.transaction(() => {
    const declared = ctx.store.must<Session>('sessions', sessionId);
    return ctx.store.update('sessions', { ...declared, ready: undefined }, declared.revision);
  });
  if (ctx.store.get<SessionTurn>('session_turns', ready.turn_id)?.state !== 'completed') return;
  const c: Command = {
    protocol_version: PROTOCOL_VERSION,
    command_id: ready.command_id,
    idempotency_key: ready.command_id,
    actor: sessionId,
    expected_revision: session.revision,
    type: 'conductor.ready',
    input: {},
  };
  const work: Promise<void> = Promise.resolve()
    .then(() => prepareReadyMerge(ctx, c, sessionId))
    .then((admit) => {
      if (!ctx.closing) ctx.store.transaction(() => admit(ctx));
    })
    .catch((error: unknown) => {
      if (!(error instanceof DomainError)) return ctx.diagnostic(error);
      ctx.store.transaction(() =>
        notifyMergeWatcher(
          ctx,
          ctx.store.must<Session>('sessions', sessionId),
          `did not land: ${error.code} (${error.message})`,
          c.command_id,
        ),
      );
    })
    .finally(() => {
      ctx.changed();
      reading.delete(work);
      ctx.completions.delete(work);
    });
  reading.add(work);
  ctx.completions.add(work);
}

type SessionStartInput = {
  project_id: string;
  workspace?: 'worktree' | 'in_place' | 'auto';
  from?: { branch: string } | { session_id: string };
};

/**
 * The git runs that read a session's start point: one in the project root, or with a start in
 * another session's worktree, the root's branch and that worktree's HEAD.
 */
function sessionStartRuns(ctx: ControlContext, input: SessionStartInput): [string, string[]][] {
  const project = ctx.store.must<Project>('projects', input.project_id),
    root = project.roots[0]!;
  if (input.from && 'session_id' in input.from) {
    const source = ctx.store.must<Session>('sessions', input.from.session_id);
    requireThat(
      source.project_id === project.id,
      'invalid_input',
      'Source session belongs to another project',
    );
    const workspace = source.workspace_id
      ? ctx.store.must<Workspace>('workspaces', source.workspace_id)
      : undefined;
    requireThat(
      workspace?.kind === 'linked_worktree' && workspaceReady(workspace),
      'invalid_input',
      'Source session has no ready worktree',
    );
    return [
      [root, ['symbolic-ref', '--quiet', 'HEAD']],
      [workspace.path, ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}']],
    ];
  }
  const start = input.from ? `refs/heads/${input.from.branch}` : 'HEAD';
  // Prints the commit, then the checked-out branch or HEAD when detached; `--` keeps the start a revision.
  return [[root, ['rev-parse', `${start}^{commit}`, '--symbolic-full-name', 'HEAD', '--']]];
}

function sessionStartOf(
  input: SessionStartInput,
  results: GitResult[],
): SessionCreatePreview & { source_branch?: string } {
  const [branch, head] = results.length === 2 ? results : [undefined, results[0]!];
  requireThat(head!.exit_code === 0, 'invalid_input', 'Session start point could not be read');
  const [baseSha, symbolic] = head!.stdout.toString().trim().split('\n') as [string, string?];
  const branchRef = branch
    ? branch.exit_code === 0
      ? branch.stdout.toString().trim()
      : undefined
    : symbolic === 'HEAD'
      ? undefined
      : symbolic;
  let baseRef = branchRef ?? 'HEAD';
  if (branch) baseRef = baseSha;
  else if (input.from && 'branch' in input.from) baseRef = `refs/heads/${input.from.branch}`;
  return {
    branch:
      input.workspace === 'in_place' ? (branchRef?.slice('refs/heads/'.length) ?? null) : null,
    base_sha: baseSha,
    base_ref: baseRef,
    ...(branchRef ? { source_branch: branchRef.slice('refs/heads/'.length) } : {}),
  };
}

/** The git answers opening a worktree session takes, read before its transaction. */
export type SessionOpening = {
  /** Whether the project's first root is itself the top level of a git checkout. */
  git: boolean;
  /** The runs of sessionStartRuns; a fork reads none. */
  start?: GitResult[];
};

/** Reads what openWorktreeSession takes from git; refuses at once a start the store refuses. */
export function readSessionOpening(
  ctx: ControlContext,
  input: SessionStartInput,
): Promise<SessionOpening> {
  const root = ctx.store.must<Project>('projects', input.project_id).roots[0]!;
  const runs = sessionStartRuns(ctx, input);
  // A folder that is not a checkout has no start point to read; ticks may ask again every 50 ms.
  return gitFolderAsync(root).then(async (git) =>
    git
      ? {
          git,
          start: await Promise.all(runs.map(([cwd, args]) => runGit(cwd, args, undefined, true))),
        }
      : { git },
  );
}

/** The start point read before the transaction, once the store has checked its source again. */
function checkedStart(
  ctx: ControlContext,
  input: SessionStartInput,
  results: GitResult[] | undefined,
) {
  sessionStartRuns(ctx, input);
  // A folder that is not a checkout reads no start point.
  requireThat(results, 'invalid_input', 'Session start point could not be read');
  return sessionStartOf(input, results);
}

export async function sessionCreatePreview(
  ctx: ControlContext,
  p: Principal,
  input: SessionStartInput,
): Promise<SessionCreatePreview> {
  projectAccess(ctx, p, input.project_id, 'project.read');
  const runs = sessionStartRuns(ctx, input);
  const { source_branch, ...preview } = sessionStartOf(
    input,
    await Promise.all(runs.map(([cwd, args]) => runGit(cwd, args, undefined, true))),
  );
  return preview;
}

function worktreeSessionChoice(
  ctx: ControlContext,
  input: ReturnType<(typeof inputSchemas)['session.create']['parse']>,
  fork = false,
) {
  const project = ctx.store.must<Project>('projects', input.project_id),
    settings = sessionDefaults(ctx, project);
  // Without a model, a session on the project's default runtime starts on its default model and effort.
  const defaults =
    input.model === undefined &&
    (input.runtime === undefined || input.runtime === settings?.runtime)
      ? settings
      : undefined;
  const model = input.model ?? (fork ? undefined : defaults?.model),
    effort = input.effort ?? (fork ? undefined : defaults?.effort);
  const runtimeName =
    input.runtime ??
    defaults?.runtime ??
    (input.model === undefined
      ? undefined
      : homeRuntime(input.model, readUserConfig(ctx.userConfigDir).model_families));
  requireThat(runtimeName, 'invalid_input', 'Give a runtime, or a model whose family names one');
  return admitWriterChoice(ctx, { runtime: runtimeName, model, effort }, settings?.fallbacks?.lead);
}

const ultracodeSession = (session: { runtime: string }): boolean => session.runtime === 'claude';

export function checkPermissionMode(
  runtime: string,
  mode: Session['permission_mode'],
  principal: Pick<Principal, 'role' | 'session_id'>,
): void {
  requireThat(
    (mode !== 'auto' || runtime === 'claude') &&
      (mode !== 'full_access' ||
        runtime === 'codex' ||
        runtime === 'claude' ||
        runtime === 'dsh') &&
      (!['auto', 'full_access'].includes(mode ?? '') ||
        (principal.role === 'user' && !principal.session_id)),
    'unsupported_capability',
    'Permission mode is unavailable for this runtime or principal',
  );
}

function sessionModel(
  ctx: ControlContext,
  session: Pick<Session, 'project_id' | 'runtime' | 'requested_model' | 'reported_model'>,
): RuntimeModel | undefined {
  const models = ctx.runtimeModels.get(`${session.project_id}:${session.runtime}`);
  const model = session.requested_model ?? session.reported_model;
  return models?.find((row) => (model ? row.id === model || row.resolved === model : row.default));
}

export function prepareSessionModels(
  ctx: ControlContext,
  principal: Principal,
  command: Command,
): Promise<void> | undefined {
  let projectId: string;
  let runtime: string;
  if (command.type === 'session.create') {
    const input = command.input as ReturnType<(typeof inputSchemas)['session.create']['parse']>;
    if (!input.fast) return;
    projectId = input.project_id;
    projectAccess(ctx, principal, projectId, command.type);
    const choice = worktreeSessionChoice(ctx, input);
    runtime = choice.runtime;
  } else if (
    command.type === 'session.setFastMode' ||
    command.type === 'session.setModel' ||
    command.type === 'session.setBackend'
  ) {
    const input = command.input as { session_id: string };
    const session = ctx.store.must<Session>('sessions', input.session_id);
    if (
      command.type === 'session.setFastMode'
        ? !(command.input as { fast: boolean }).fast
        : !session.fast
    )
      return;
    projectId = session.project_id;
    runtime = session.runtime;
    projectAccess(ctx, principal, projectId, command.type);
  } else return;
  const adapter = ctx.adapters.get(runtime);
  requireThat(adapter?.models, 'unsupported_capability', 'Runtime does not list its models');
  const project = ctx.store.must<Project>('projects', projectId);
  return adapter.models(project.roots[0] ?? personalAgentFolder(ctx)).then((models) => {
    ctx.runtimeModels.set(`${projectId}:${runtime}`, models);
  });
}

/** The text cut to 40 UTF-16 units, a cut one ending in "…" and never inside a surrogate pair. */
function derivedTitle(text: string): string {
  if (text.length <= 40) return text;
  const end = /[\uD800-\uDBFF]/.test(text[38]!) ? 38 : 39;
  return `${text.slice(0, end)}…`;
}

/** openWorktreeSession's checks in the store alone. */
export function checkWorktreeSession(
  ctx: ControlContext,
  input: ReturnType<(typeof inputSchemas)['session.create']['parse']>,
  forkSource?: Session,
  principal: Pick<Principal, 'role' | 'session_id'> = { role: 'user' },
) {
  requireThat(
    input.workspace === 'in_place' || ctx.workspaceRoot !== undefined,
    'invalid_workspace',
    'A managed workspace root is required for worktree sessions',
  );
  const project = ctx.store.must<Project>('projects', input.project_id);
  const { runtime: runtimeName, model, effort } = worktreeSessionChoice(ctx, input, !!forkSource);
  checkPermissionMode(runtimeName, input.permission_mode, principal);
  if (input.fast) {
    requireThat(
      principal.role === 'user' && !principal.session_id,
      'unsupported_capability',
      'Only user can select fast mode',
    );
    requireThat(
      sessionModel(ctx, { project_id: project.id, runtime: runtimeName, requested_model: model })
        ?.fast,
      'unsupported_capability',
      'Model has no fast mode',
    );
  }
  requireThat(
    !input.ultracode ||
      (ultracodeSession({ runtime: runtimeName }) &&
        principal.role === 'user' &&
        !principal.session_id),
    'unsupported_capability',
    'Only the user can turn on ultracode, in a Claude session',
  );
  if (input.backend !== undefined) backendProfile(ctx, runtimeName, input.backend);
  const deviceId = input.device_id ?? forkSource?.device_id ?? 'local';
  // The user folder has no checkpoint to push to a device.
  requireThat(
    input.workspace !== 'in_place' || deviceId === 'local',
    'invalid_input',
    'A session in the project folder runs on this machine',
  );
  if (deviceId !== 'local') {
    requireThat(
      Object.hasOwn(readUserConfig(ctx.userConfigDir).devices ?? {}, deviceId),
      'invalid_input',
      `Unknown device ${deviceId}`,
    );
    const device = ctx.devices?.get(deviceId);
    requireThat(
      device?.online,
      'invalid_input',
      `Device ${deviceId} is offline: ${device?.error ?? 'not probed yet'}`,
    );
    requireThat(
      device.runtimes[runtimeName] && device.home,
      'invalid_input',
      `The last probe of device ${deviceId} found no ${runtimeName} runtime or no home directory`,
    );
    requireThat(
      input.backend === undefined,
      'invalid_input',
      `A session on device ${deviceId} cannot use a backend, whose key would reach the device command line`,
    );
  }
  return { project, runtimeName, model, effort, deviceId };
}

/** Opens a session in a new worktree of the project's first root and queues its first turn. */
export function openWorktreeSession(
  ctx: ControlContext,
  input: ReturnType<(typeof inputSchemas)['session.create']['parse']>,
  cause: string,
  opening: SessionOpening,
  fork?: {
    source: Session;
    workspace: Workspace;
    /** The fork's checkpoint ref, written already under the ids the workspace and session get. */
    ref: string;
    workspace_id: string;
    session_id: string;
    before_turn_id?: string;
    before_span_id?: string;
    native_fork?: Session['native_fork'];
  },
  principal: Pick<Principal, 'role' | 'session_id'> = { role: 'user' },
  /** The title the worktree folder is named after, in place of the first message. */
  name?: string,
  worktreeReason?: Session['worktree_reason'],
): Session {
  const { project, runtimeName, model, effort, deviceId } = checkWorktreeSession(
    ctx,
    input,
    fork?.source,
    principal,
  );
  // A fork starts from its checkpoint and keeps the source's branch, so it reads no start point.
  const start =
    input.workspace === 'in_place' || fork ? undefined : checkedStart(ctx, input, opening.start);
  // The project folder's HEAD, which a session the user opens there counts its changes from.
  const folderHead =
    input.workspace === 'in_place' && opening.start?.[0]?.exit_code === 0
      ? opening.start[0].stdout.toString().split('\n')[0]!.trim()
      : undefined;
  const registered =
    input.workspace === 'in_place'
      ? registerInPlaceWorkspace(ctx, { project_id: project.id, cwd: project.roots[0]! }, cause)
      : registerWorkspace(
          ctx,
          {
            project_id: project.id,
            kind: 'linked_worktree',
            source: fork ? fork.workspace.source! : project.roots[0]!,
            base_ref: fork ? `${fork.ref}^` : input.from ? start!.base_sha : start!.base_ref,
            name: name ?? input.input.split('\n').find((line) => line.trim() !== ''),
            ...(fork ? { id: fork.workspace_id } : {}),
          },
          cause,
          opening.git,
        );
  let workspace = start?.source_branch
    ? ctx.store.update(
        'workspaces',
        { ...registered, source_branch: start.source_branch },
        registered.revision,
      )
    : registered;
  const sessionId = fork?.session_id ?? id();
  if (fork)
    workspace = ctx.store.update(
      'workspaces',
      {
        ...workspace,
        source_branch: fork.workspace.source_branch,
        base_sha: fork.workspace.base_sha,
        provisioning: { ...workspace.provisioning!, checkpoint: fork.ref },
      },
      workspace.revision,
    );
  const session = insert<Session>(
    ctx,
    'sessions',
    {
      ...(fork
        ? {
            forked_from: {
              session_id: fork.source.id,
              ...(fork.before_turn_id ? { before_turn_id: fork.before_turn_id } : {}),
              ...(fork.before_span_id ? { before_span_id: fork.before_span_id } : {}),
            },
          }
        : {}),
      ...(fork?.native_fork
        ? { native_fork: fork.native_fork, native_state_dir: fork.source.native_state_dir }
        : {}),
      project_id: project.id,
      runtime: runtimeName,
      ...(input.backend !== undefined ? { backend_id: input.backend } : {}),
      requested_model: model,
      requested_effort: effort,
      device_id: deviceId,
      remote_pull: { status: 'not_needed', changed_at: new Date(ctx.store.now()).toISOString() },
      id: sessionId,
      revision: 1,
      state: 'running',
      turn_count: 1,
      workspace_id: workspace.id,
      ...(input.workspace === 'in_place'
        ? { in_place: folderHead ? { base_sha: folderHead } : {} }
        : {}),
      ...(worktreeReason ? { worktree_reason: worktreeReason } : {}),
      permission_mode: input.permission_mode,
      ...(input.fast ? { fast: true as const } : {}),
      ...(input.ultracode ? { ultracode: true as const } : {}),
      ...(input.purpose === 'project_setup' ? { project_setup: true as const } : {}),
      ...(input.purpose === 'conductor' ? { conductor: true as const } : {}),
      title: derivedTitle(
        (input.input.split('\n').find((line) => line.trim() !== '') ?? '').trim(),
      ),
    },
    'session.opened',
    project.id,
    cause,
  );
  const extras = turnExtras(ctx, session, input);
  const turn = queuedTurn(session, input.input, 'send', {
    ...extras,
    // The guide goes ahead of the user's words but stays out of the thread.
    ...(input.purpose === 'project_setup'
      ? {
          reference_context: [projectSetupSkill, extras.reference_context]
            .filter((part) => part !== undefined)
            .join('\n\n'),
        }
      : {}),
    ...(fork && !fork.native_fork
      ? { handoff: buildHandoff(ctx, fork.source, fork.before_turn_id) }
      : {}),
  });
  // A worktree still being prepared queues this turn when it becomes ready.
  if (workspaceReady(workspace)) ctx.store.enqueue('session.turn', { turn_id: turn.id });
  insert(ctx, 'session_turns', turn, 'turn.queued', project.id, cause);
  ctx.store.event('session.turn.delivery', turn, turn.project_id, { delivery: 'pending' }, cause);
  return session;
}

function archiveSession(ctx: ControlContext, sessionId: string, cause?: string): Session {
  const session = ctx.store.must<Session>('sessions', sessionId);
  if (session.archived_at) return session;
  unsnooze(ctx, session.id, 'archived', cause);
  const current = ctx.store.must<Session>('sessions', session.id);
  const next = ctx.store.update<Session>(
    'sessions',
    { ...current, archived_at: new Date(ctx.store.now()).toISOString() },
    current.revision,
  );
  ctx.store.event(
    'session.archived',
    next,
    next.project_id,
    { archived_at: next.archived_at },
    cause,
  );
  return next;
}

/** session.fork's checks before git. */
function forkRequest(ctx: ControlContext, p: Principal, c: Command) {
  requireThat(p.role === 'user', 'permission_denied', 'Only user can fork a session');
  const input = inputSchemas['session.fork'].parse(c.input),
    source = ctx.store.must<Session>('sessions', input.session_id);
  projectAccess(ctx, p, source.project_id, c.type);
  revision(ctx, c);
  const workspace = source.workspace_id
    ? ctx.store.must<Workspace>('workspaces', source.workspace_id)
    : undefined;
  requireThat(
    workspace?.kind === 'linked_worktree',
    'invalid_state',
    'Only a git worktree session can be forked',
  );
  let native_fork: Session['native_fork'];
  if (input.before_span_id) {
    requireThat(
      (input.runtime ?? source.runtime) === source.runtime &&
        sessionAdapter(ctx, source)?.report.capabilities.fork_within_turn?.status === 'supported',
      'unsupported_capability',
      `${source.runtime} does not support forks within a turn`,
    );
    const boundary = ctx.store
      .kindEvents(source.project_id, ['agent.tool.started'])
      .filter((event) => event.aggregate_id === source.id)
      .map((event) => event.payload as AgentEvent)
      .find(
        (event) => event.kind === 'tool.started' && event.tool_call_id === input.before_span_id,
      );
    const span = ctx.trace
      ?.lanes(source.project_id)
      .find(({ lane }) => lane.session_id === source.id)
      ?.spans.find((span) => span.id === input.before_span_id);
    requireThat(boundary || span, 'invalid_input', 'Span does not belong to this session');
    const after = span?.native_history_before ?? boundary?.native_history_before;
    requireThat(
      source.native_id && after,
      'unsupported_capability',
      'Span has no native history fork point',
    );
    native_fork = { session_id: source.native_id, after };
  }
  return { input, source, workspace, native_fork };
}

type ForkRequest = ReturnType<typeof forkRequest>;

/** Whether the fork's start point is one of the source's checkpoints, which git lists. */
const forkFromCheckpoint = ({ input, source }: ForkRequest) =>
  input.before_turn_id !== undefined || (source.state === 'running' && !input.before_span_id);

/** The commit of each of the source session's checkpoints by ref, in one read. */
async function checkpointCommits({ source, workspace }: ForkRequest) {
  const listed = await runGit(
    workspace.path,
    [
      'for-each-ref',
      '--format=%(refname) %(objectname)',
      `${CHECKPOINTS}/${workspace.id}/${source.id}/`,
    ],
    undefined,
    true,
  );
  return new Map(
    listed.stdout
      .toString()
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(' ') as [string, string]),
  );
}

/**
 * The checkpoint commit the fork starts from, undefined for the current files, and the source turn
 * it forks before; refs holds the source's checkpoint commits by ref.
 */
function forkPoint(
  ctx: ControlContext,
  { input, source, workspace }: ForkRequest,
  refs: Map<string, string>,
): { checkpoint?: string; before_turn_id?: string } {
  let checkpoint: string | undefined;
  let beforeTurnId = input.before_turn_id;
  if (input.before_turn_id) {
    const turn = ctx.store.get<SessionTurn>('session_turns', input.before_turn_id);
    const found =
      turn?.session_id === source.id
        ? refs.get(checkpointRef(workspace, source.id, turn.id))
        : undefined;
    requireThat(found, 'invalid_state', 'Turn has no checkpoint');
    checkpoint = found;
  } else if (source.state === 'running' && !input.before_span_id) {
    // The end of the last completed turn is the checkpoint the next turn took before it ran.
    const turns = ctx.store
      .list<SessionTurn>('session_turns')
      .filter((turn) => turn.session_id === source.id && turn.kind === 'send');
    const at = turns.findLastIndex((turn) => turn.state === 'completed' && !turn.rolled_back);
    requireThat(
      at !== -1,
      'invalid_state',
      'Source session has no completed turn to fork from yet',
    );
    const later = turns.slice(at + 1);
    beforeTurnId = later[0]?.id;
    // Without a later checkpoint no turn has run since, so the current files are that end.
    const uncaptured = new Set(
      ctx.store
        .kindEvents(source.project_id, ['session.checkpoint_failed'])
        .filter((event) => event.aggregate_id === source.id)
        .map((event) => (event.payload as { turn_id: string }).turn_id),
    );
    for (const turn of later) {
      const found = refs.get(checkpointRef(workspace, source.id, turn.id));
      // A turn that ran without its checkpoint has changed the current files already.
      requireThat(
        found !== undefined || !uncaptured.has(turn.id),
        'invalid_state',
        'A later turn of the source session has no checkpoint; fork from an earlier turn',
      );
      if (found === undefined) continue;
      checkpoint = found;
      break;
    }
  } else {
    requireThat(
      source.state === 'open' &&
        !source.stop_pending &&
        !source.rollback_pending &&
        source.merge?.state !== 'running',
      'invalid_state',
      'Source session must be idle to fork its current files',
    );
  }
  return { checkpoint, before_turn_id: beforeTurnId };
}

/**
 * Lists the source's checkpoints and freezes the fork's files under its ref outside the
 * transaction, under the ids the fork's workspace and session then get.
 */
function prepareFork(ctx: ControlContext, p: Principal, c: Command): Promise<Handler> {
  const request = forkRequest(ctx, p, c);
  const listed = forkFromCheckpoint(request);
  // The current files need no checkpoint list, so their fork is refused at once.
  if (!listed) forkPoint(ctx, request, new Map());
  const ids = { workspace_id: id(), session_id: id() };
  const ref = checkpointRef({ id: ids.workspace_id }, ids.session_id, 'fork');
  return (async () => {
    const refs = listed ? await checkpointCommits(request) : new Map<string, string>();
    const git = await gitFolderAsync(request.workspace.source!);
    const point = forkPoint(ctx, request, refs);
    await forkCheckpoint(request.workspace, ref, point.checkpoint);
    return (ctx: ControlContext, p: Principal, c: Command) => {
      ctx.rollback?.push(() => {
        const removal: Promise<void> = runGit(
          request.workspace.path,
          ['update-ref', '-d', ref],
          undefined,
          true,
        )
          .then(() => undefined)
          .finally(() => ctx.completions.delete(removal));
        ctx.completions.add(removal);
      });
      const current = forkRequest(ctx, p, c);
      const again = forkPoint(ctx, current, refs);
      requireThat(
        again.checkpoint === point.checkpoint && again.before_turn_id === point.before_turn_id,
        'conflict',
        'The source session moved while its files were frozen; fork it again',
      );
      return forkSession(ctx, c, current, again.before_turn_id, { ref, ...ids }, git);
    };
  })();
}

function forkSession(
  ctx: ControlContext,
  c: Command,
  { input, source, workspace, native_fork }: ForkRequest,
  beforeTurnId: string | undefined,
  frozen: { ref: string; workspace_id: string; session_id: string },
  git: boolean,
): Session {
  const moved = input.runtime !== undefined && input.runtime !== source.runtime;
  const session = openWorktreeSession(
    ctx,
    {
      project_id: source.project_id,
      runtime: input.runtime ?? source.runtime,
      backend: moved ? undefined : source.backend_id,
      // Another runtime starts on its own defaults; an elevated mode does not carry over.
      model: input.model ?? (moved ? undefined : source.requested_model),
      effort: input.effort ?? (moved ? undefined : source.requested_effort),
      permission_mode:
        moved && ['auto', 'full_access'].includes(source.permission_mode ?? '')
          ? 'ask'
          : (source.permission_mode ?? 'ask'),
      input: input.input,
      attachments: input.attachments,
      skills: input.skills,
      refs: input.refs,
    },
    c.command_id,
    { git },
    {
      source,
      workspace,
      ...frozen,
      before_turn_id: beforeTurnId,
      before_span_id: input.before_span_id,
      native_fork,
    },
  );
  ctx.store.event(
    'session.forked',
    session,
    session.project_id,
    {
      source_session_id: source.id,
      before_turn_id: beforeTurnId,
      ...(input.before_span_id ? { before_span_id: input.before_span_id } : {}),
    },
    c.command_id,
  );
  return session;
}

/** The session commands whose git runs before their transaction, through prepareSessionCommand. */
export const isPreparedSessionCommand = (type: string): boolean =>
  type === 'session.create' ||
  type === 'session.merge' ||
  type === 'session.fork' ||
  type === 'session.gates.run';

/**
 * Refuses at once what the store refuses, then reads or writes the command's git outside the
 * transaction; the returned handler checks again and records the command.
 */
export function prepareSessionCommand(
  ctx: ControlContext,
  p: Principal,
  c: Command,
): Promise<Handler> {
  if (c.type === 'session.create') return prepareCreate(ctx, p, c);
  if (c.type === 'session.merge') return prepareMerge(ctx, p, c);
  return c.type === 'session.fork' ? prepareFork(ctx, p, c) : prepareGateRun(ctx, p, c);
}

function createInput(ctx: ControlContext, p: Principal, c: Command) {
  requireThat(p.role === 'user', 'permission_denied', 'Only user can create a session');
  const input = c.input as ReturnType<(typeof inputSchemas)['session.create']['parse']>;
  projectAccess(ctx, p, input.project_id, c.type);
  revision(ctx, c);
  return folderChoice(ctx, input);
}

/**
 * Where a session opened with workspace auto works: the project folder while no session writes
 * there, else a worktree that names the writer; a start point gets a worktree.
 */
function folderChoice(
  ctx: ControlContext,
  input: ReturnType<(typeof inputSchemas)['session.create']['parse']>,
): {
  input: ReturnType<(typeof inputSchemas)['session.create']['parse']>;
  reason?: Session['worktree_reason'];
} {
  if (input.workspace !== 'auto') return { input };
  if (input.from) return { input: { ...input, workspace: 'worktree' } };
  const holder = folderWriter(ctx, ctx.store.must<Project>('projects', input.project_id));
  return holder
    ? {
        input: { ...input, workspace: 'worktree' },
        reason: { holder_session_id: holder.id },
      }
    : { input: { ...input, workspace: 'in_place' } };
}

/** Refuses at once what the store refuses, then reads the start point; the handler checks again. */
function prepareCreate(ctx: ControlContext, p: Principal, c: Command): Promise<Handler> {
  const { input } = createInput(ctx, p, c);
  checkWorktreeSession(ctx, input, undefined, p);
  for (const ref of input.refs ?? [])
    if (ref.kind === 'session') referencedSession(ctx, input.project_id, ref.id);
  return readSessionOpening(ctx, input).then(
    (opening) => (ctx: ControlContext, p: Principal, c: Command) => {
      const { input, reason } = createInput(ctx, p, c);
      const session = openWorktreeSession(
        ctx,
        input,
        c.command_id,
        opening,
        undefined,
        p,
        undefined,
        reason,
      );
      if (input.resident) {
        const project = assignResident(
          ctx,
          ctx.store.must<Project>('projects', session.project_id),
          session.id,
          c.command_id,
        );
        if (input.resident.instructions !== undefined)
          setResidentInstructions(ctx, project, input.resident.instructions, c.command_id);
        for (const routine of input.resident.routines ?? [])
          saveRoutine(
            ctx,
            ctx.store.must<Project>('projects', session.project_id),
            routine,
            c.command_id,
          );
      }
      return session;
    },
  );
}

function commentSession(ctx: ControlContext, sessionId: string): Session {
  const session = ctx.store.must<Session>('sessions', sessionId);
  requireThat(session.state !== 'closed' && !session.outcome, 'invalid_state', 'Session has ended');
  return session;
}

/**
 * Whether the native process runs a turn or has an input on its way to it: an idle process
 * closes only while its session is open, so a queued input would run with the old settings.
 */
function nativeTurnBusy(ctx: ControlContext, session: Session): boolean {
  return (
    nativeTurnActive(ctx, session) ||
    (session.state === 'running' &&
      [...ctx.handles.values()].some((handle) => handle.platform_session_id === session.id))
  );
}

export const workbenchSessionHandlers: Handlers = {
  'session.comment.add': (ctx, p, c) => {
    userOnly(p);
    const input = c.input as ReturnType<(typeof inputSchemas)['session.comment.add']['parse']>,
      session = commentSession(ctx, input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    revision(ctx, c);
    const comment: SessionComment = {
      id: id(),
      revision: 1,
      ...input,
      created_at: ctx.store.now(),
      state: 'open',
    };
    ctx.store.insert('session_comments', comment);
    ctx.store.event('session.comment_added', session, session.project_id, comment, c.command_id);
    return comment;
  },
  'session.comment.resolve': (ctx, p, c) => {
    userOnly(p);
    const input = c.input as ReturnType<(typeof inputSchemas)['session.comment.resolve']['parse']>,
      comment = ctx.store.must<SessionComment>('session_comments', input.comment_id),
      session = commentSession(ctx, comment.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    revision(ctx, c, comment);
    const next = ctx.store.update<SessionComment>(
      'session_comments',
      { ...comment, state: input.state },
      comment.revision,
    );
    ctx.store.event('session.comment_resolved', session, session.project_id, next, c.command_id);
    return next;
  },
  'session.comment.delete': (ctx, p, c) => {
    userOnly(p);
    const input = c.input as ReturnType<(typeof inputSchemas)['session.comment.delete']['parse']>,
      comment = ctx.store.must<SessionComment>('session_comments', input.comment_id),
      session = commentSession(ctx, comment.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    revision(ctx, c, comment);
    ctx.store.remove('session_comments', comment.id, comment.revision);
    ctx.store.event('session.comment_deleted', session, session.project_id, comment, c.command_id);
    return comment;
  },
  'session.rename': (ctx, p, c) => {
    requireThat(p.role === 'user', 'permission_denied', 'Only user can rename a session');
    const input = inputSchemas['session.rename'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    requireThat(
      !p.project_id || p.project_id === session.project_id,
      'permission_denied',
      'Session belongs to another project',
    );
    requireThat(!session.baseline, 'invalid_state', 'A baseline session cannot be renamed');
    revision(ctx, c, session);
    const next = ctx.store.update(
      'sessions',
      { ...session, title: input.title, title_source: 'user' as const },
      session.revision,
    );
    ctx.store.event('session.renamed', next, next.project_id, { title: next.title }, c.command_id);
    return next;
  },
  'session.discard': (ctx, p, c) => {
    requireThat(p.role === 'user', 'permission_denied', 'Only user can discard a session');
    const cause = c.command_id,
      input = inputSchemas['session.discard'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    requireThat(
      (session.workspace_id || session.baseline) && !session.outcome,
      'invalid_state',
      'Only a worktree or baseline session without an outcome can be discarded',
    );
    refuseAdopted(ctx, session, 'A session in the user folder cannot be discarded; delete it');
    revision(ctx, c, session);
    if (session.baseline) return discardBaselineSession(ctx, session, cause);
    return stopWorktreeSession(
      ctx,
      session,
      { reason: 'Discarded by the user', by: 'user' },
      cause,
    );
  },
  'session.pin': (ctx, p, c) => {
    requireThat(p.role === 'user', 'permission_denied', 'Only user can pin a session');
    const input = inputSchemas['session.pin'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    revision(ctx, c, session);
    if (!!session.pinned_at === input.pinned) return session;
    const { pinned_at: _, ...rest } = session;
    const next = ctx.store.update<Session>(
      'sessions',
      input.pinned ? { ...rest, pinned_at: new Date(ctx.store.now()).toISOString() } : rest,
      session.revision,
    );
    if (input.pinned)
      ctx.store.event(
        'session.pinned',
        next,
        next.project_id,
        { pinned_at: next.pinned_at },
        c.command_id,
      );
    else ctx.store.event('session.unpinned', next, next.project_id, {}, c.command_id);
    return next;
  },
  'session.snooze': (ctx, p, c) => {
    requireThat(p.role === 'user', 'permission_denied', 'Only user can snooze a session');
    const input = inputSchemas['session.snooze'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    revision(ctx, c, session);
    requireThat(
      !input.snoozed || !session.archived_at,
      'invalid_state',
      'An archived session cannot be snoozed',
    );
    if (!!session.snoozed_at === input.snoozed) return session;
    if (!input.snoozed) {
      unsnooze(ctx, session.id, 'user', c.command_id);
      return ctx.store.must<Session>('sessions', session.id);
    }
    const next = ctx.store.update<Session>(
      'sessions',
      { ...session, snoozed_at: new Date(ctx.store.now()).toISOString() },
      session.revision,
    );
    ctx.store.event(
      'session.snoozed',
      next,
      next.project_id,
      { snoozed_at: next.snoozed_at },
      c.command_id,
    );
    return next;
  },
  'session.archive': (ctx, p, c) => {
    requireThat(p.role === 'user', 'permission_denied', 'Only user can archive a session');
    const input = inputSchemas['session.archive'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    const waiting = ctx.store
      .list<Approval>('approvals')
      .filter(
        (approval) =>
          approval.kind === 'permission' &&
          approval.state === 'pending' &&
          approval.session_id === session.id,
      ).length;
    requireThat(
      (session.workspace_id || session.baseline || session.runtime_review) &&
        session.state !== 'reconciling' &&
        ['merged', 'discarded', 'failed', 'done', 'idle'].includes(
          listedState(ctx, session, waiting, newestBaselineId(ctx, session.project_id)),
        ),
      'invalid_state',
      'Only merged, discarded, failed, done, idle or ready sessions can be archived',
    );
    revision(ctx, c, session);
    return archiveSession(ctx, session.id, c.command_id);
  },
  'session.unarchive': (ctx, p, c) => {
    requireThat(p.role === 'user', 'permission_denied', 'Only user can restore a session');
    const input = inputSchemas['session.unarchive'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    revision(ctx, c, session);
    if (!session.archived_at) return session;
    const { archived_at: _, ...rest } = session;
    const next = ctx.store.update<Session>('sessions', rest, session.revision);
    ctx.store.event('session.unarchived', next, next.project_id, {}, c.command_id);
    return next;
  },
  'session.delete': (ctx, p, c) => {
    requireThat(p.role === 'user', 'permission_denied', 'Only user can delete a session');
    const cause = c.command_id,
      input = inputSchemas['session.delete'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    requireThat(
      session.workspace_id || session.baseline || session.intro || session.runtime_review,
      'invalid_state',
      'Only a worktree, baseline, introduction or runtime analysis session can be deleted',
    );
    admitDelete(ctx, session);
    revision(ctx, c, session);
    const title = session.title ?? '';
    if (session.intro || session.runtime_review) {
      requireThat(
        sessionEnded(ctx, session.id),
        'resource_busy',
        session.intro
          ? 'Wait for the introduction session to end'
          : 'Wait for the runtime analysis to end',
      );
      deleteSessionRows(ctx, session, title, cause);
      return session;
    }
    if (session.baseline) {
      deleteSessionRows(ctx, discardBaselineSession(ctx, session, cause), title, cause);
      return session;
    }
    if (session.outcome) {
      deleteSessionRows(ctx, session, title, cause);
      return session;
    }
    const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id!);
    if (['queued', 'running'].includes(workspace.provisioning?.state ?? '')) {
      cancelProvisioning(ctx, workspace, cause);
      failWorkbenchTurns(ctx, session, 'Session deleted');
      // The removal waits for provisioning to stop, when no session row is left to ask for it.
      ctx.store.enqueue('workspace.remove', { workspace_id: workspace.id, reason: 'discarded' });
      deleteSessionRows(ctx, discardSession(ctx, session.id, cause, false), title, cause);
      return session;
    }
    if (!nativeKeys(ctx, session.id).length) {
      deleteSessionRows(ctx, discardSession(ctx, session.id, cause), title, cause);
      return session;
    }
    // As with discard, the worktree is removed only after its native process has closed. The stop
    // on the row refuses new input meanwhile, and finishStops or recovery finishes the delete.
    const stop = { reason: DELETE_REASON, by: 'user' as const, at: ctx.store.now() };
    ctx.store.update('sessions', { ...session, stop_requested: stop }, session.revision);
    const failed = (error: string): void => {
      const current = ctx.store.must<Session>('sessions', session.id);
      ctx.store.event('session.delete_failed', current, current.project_id, { error }, cause);
    };
    // A rolled-back command leaves the session and its process as they were.
    const committed = afterCommit(ctx);
    const completion = Promise.resolve()
      .then(() => (committed() ? closeNativeProcesses(ctx, session.id) : undefined))
      .then(
        (closed) =>
          rollbackTransaction(ctx, () => {
            const current = ctx.store.get<Session>('sessions', session.id);
            if (closed === undefined || !current) return;
            if (!closed) return failed('The native process did not confirm it stopped');
            // What the command checked may have changed while the process closed.
            try {
              admitDelete(ctx, current);
            } catch (error) {
              if (!(error instanceof DomainError)) throw error;
              // A stop left on the row would have finishStops discard the session after all.
              if (JSON.stringify(current.stop_requested) === JSON.stringify(stop)) {
                const { stop_requested: _, ...rest } = current;
                ctx.store.update<Session>('sessions', rest, current.revision);
              }
              return failed(error.message);
            }
            deleteSessionRows(
              ctx,
              current.outcome ? current : discardSession(ctx, session.id, cause),
              title,
              cause,
            );
          }),
        (error: unknown) => ctx.store.transaction(() => failed(String(error))),
      )
      .finally(() => {
        ctx.completions.delete(completion);
        ctx.changed();
      });
    ctx.completions.add(completion);
    return session;
  },
  'session.gates.cancel': (ctx, p, c) => {
    requireThat(
      p.role === 'user' && !p.session_id,
      'permission_denied',
      'Only user can cancel the session gates',
    );
    const input = inputSchemas['session.gates.cancel'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    revision(ctx, c, session);
    requireThat(gateOperationActive(session), 'invalid_state', 'No explicit gate run is active');
    if (session.gate_run!.state === 'cancelling') return session;
    const next = ctx.store.update(
      'sessions',
      { ...session, gate_run: { ...session.gate_run!, state: 'cancelling' as const } },
      session.revision,
    );
    ctx.store.event(
      'session.gate_run_cancel_requested',
      next,
      next.project_id,
      { run_id: next.gate_run!.id },
      c.command_id,
    );
    return next;
  },
  'session.merge.cancel': (ctx, p, c) => {
    requireThat(
      p.role === 'user' && !p.session_id,
      'permission_denied',
      'Only user can cancel a merge',
    );
    const input = inputSchemas['session.merge.cancel'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    revision(ctx, c, session);
    requireThat(
      !session.outcome && session.merge?.state === 'running',
      'invalid_state',
      'No merge is active',
    );
    if (session.merge.cancel_requested) return session;
    const next = ctx.store.update(
      'sessions',
      { ...session, merge: { ...session.merge, cancel_requested: true } },
      session.revision,
    );
    ctx.store.event('session.merge_cancel_requested', next, next.project_id, {}, c.command_id);
    return next;
  },
  'session.setConnectors': (ctx, p, c) => {
    requireThat(p.role === 'user', 'permission_denied', 'Only user can change session connectors');
    const input = inputSchemas['session.setConnectors'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    requireThat(
      session.workspace_id && !session.outcome,
      'invalid_state',
      'Only an unfinished workspace session can change connectors',
    );
    revision(ctx, c, session);
    const next = ctx.store.update(
      'sessions',
      { ...session, enabled_user_connectors: input.enabled },
      session.revision,
    );
    ctx.store.event(
      'session.connectors_changed',
      next,
      next.project_id,
      { enabled: input.enabled },
      c.command_id,
    );
    const committed = afterCommit(ctx);
    const completion = Promise.resolve()
      .then(() => {
        if (committed()) releaseIdleConversation(ctx, session);
      })
      .finally(() => ctx.completions.delete(completion));
    ctx.completions.add(completion);
    return next;
  },
  'session.setPermissionMode': (ctx, p, c) => {
    requireThat(p.role === 'user', 'permission_denied', 'Only user can change the permission mode');
    const cause = c.command_id,
      input = inputSchemas['session.setPermissionMode'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    requireThat(
      !session.outcome,
      'invalid_state',
      'Only an unfinished session has a permission mode',
    );
    // A session without a workspace runs read-only, which only asking and planning keep.
    requireThat(
      session.workspace_id || READ_ONLY_MODES.includes(input.permission_mode),
      'unsupported_capability',
      'A read-only session only asks or plans',
    );
    revision(ctx, c, session);
    checkPermissionMode(session.runtime, input.permission_mode, p);
    const adapter = sessionAdapter(ctx, session),
      handle = [...ctx.handles.values()].find((h) => h.platform_session_id === session.id);
    requireThat(
      adapter?.setPermissionMode || !nativeTurnBusy(ctx, session),
      'unsupported_capability',
      'Runtime cannot change the permission mode during a turn',
    );
    const next = ctx.store.update(
      'sessions',
      { ...session, permission_mode: input.permission_mode },
      session.revision,
    );
    ctx.store.event(
      'session.permission_mode_changed',
      next,
      next.project_id,
      { permission_mode: input.permission_mode },
      cause,
    );
    // Without a live handle, the next native session starts in the stored mode.
    if (!handle) return next;
    const committed = afterCommit(ctx);
    const previous = session.permission_mode ?? 'ask';
    const completion = Promise.resolve()
      .then(() => {
        if (!committed()) return;
        // An idle process without a setter closes, and the next input resumes it in the new mode.
        if (!adapter?.setPermissionMode) return releaseIdleConversation(ctx, session);
        return applyPermissionMode(ctx, adapter, handle, previous, input.permission_mode, cause);
      })
      .finally(() => ctx.completions.delete(completion));
    ctx.completions.add(completion);
    return next;
  },
  'session.setUltracode': (ctx, p, c) => {
    requireThat(
      p.role === 'user' && !p.session_id,
      'unsupported_capability',
      'Only user can turn on ultracode',
    );
    const input = inputSchemas['session.setUltracode'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    requireThat(
      session.workspace_id && !session.outcome,
      'invalid_state',
      'Only an unfinished worktree session can change ultracode',
    );
    revision(ctx, c, session);
    requireThat(
      !input.ultracode || ultracodeSession(session),
      'unsupported_capability',
      'Ultracode runs only in a Claude session outside a board task',
    );
    const adapter = sessionAdapter(ctx, session),
      handle = [...ctx.handles.values()].find(
        (handle) => handle.platform_session_id === session.id,
      );
    requireThat(
      adapter?.setUltracode || !nativeTurnBusy(ctx, session),
      'unsupported_capability',
      'Runtime cannot change ultracode during a turn',
    );
    const next = ctx.store.update(
      'sessions',
      { ...session, ultracode: input.ultracode ? (true as const) : undefined },
      session.revision,
    );
    ctx.store.event(
      'session.ultracode_changed',
      next,
      next.project_id,
      { ultracode: input.ultracode },
      c.command_id,
    );
    if (!handle) return next;
    const committed = afterCommit(ctx);
    const completion = Promise.resolve()
      .then(() => {
        if (!committed()) return;
        if (!adapter?.setUltracode) return releaseIdleConversation(ctx, session);
        return applyUltracode(
          ctx,
          adapter,
          handle,
          session.ultracode === true,
          input.ultracode,
          c.command_id,
        );
      })
      .finally(() => ctx.completions.delete(completion));
    ctx.completions.add(completion);
    return next;
  },
  'session.setFastMode': (ctx, p, c) => {
    requireThat(
      p.role === 'user' && !p.session_id,
      'unsupported_capability',
      'Only user can select fast mode',
    );
    const input = inputSchemas['session.setFastMode'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    requireThat(
      session.workspace_id && !session.outcome,
      'invalid_state',
      'Only an unfinished worktree session can change fast mode',
    );
    revision(ctx, c, session);
    requireThat(
      !input.fast || sessionModel(ctx, session)?.fast,
      'unsupported_capability',
      'Model has no fast mode',
    );
    const adapter = sessionAdapter(ctx, session),
      handle = [...ctx.handles.values()].find(
        (handle) => handle.platform_session_id === session.id,
      );
    requireThat(
      adapter?.setFastMode || !nativeTurnBusy(ctx, session),
      'unsupported_capability',
      'Runtime cannot change fast mode during a turn',
    );
    const next = ctx.store.update(
      'sessions',
      { ...session, fast: input.fast ? (true as const) : undefined },
      session.revision,
    );
    ctx.store.event(
      'session.fast_mode_changed',
      next,
      next.project_id,
      { fast: input.fast },
      c.command_id,
    );
    if (!handle) return next;
    const committed = afterCommit(ctx);
    const completion = Promise.resolve()
      .then(() => {
        if (!committed()) return;
        if (!adapter?.setFastMode) return releaseIdleConversation(ctx, session);
        return applyFastMode(ctx, adapter, handle, session.fast === true, input.fast, c.command_id);
      })
      .finally(() => ctx.completions.delete(completion));
    ctx.completions.add(completion);
    return next;
  },
  'session.setModel': (ctx, p, c) => {
    requireThat(p.role === 'user', 'permission_denied', 'Only user can change the model');
    const cause = c.command_id,
      input = inputSchemas['session.setModel'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    requireThat(
      session.workspace_id && !session.outcome,
      'invalid_state',
      'Only an unfinished worktree session can change its model',
    );
    revision(ctx, c, session);
    requireThat(
      sessionAdapter(ctx, session)?.setModel || !nativeTurnBusy(ctx, session),
      'unsupported_capability',
      'Runtime cannot change the model during a turn',
    );
    return changeModel(ctx, session, input.model, input.effort, cause);
  },
  'session.setBackend': (ctx, p, c) => {
    requireThat(p.role === 'user', 'permission_denied', 'Only user can change the backend');
    const cause = c.command_id,
      input = inputSchemas['session.setBackend'].parse(c.input),
      session = ctx.store.must<Session>('sessions', input.session_id);
    projectAccess(ctx, p, session.project_id, c.type);
    requireThat(
      session.workspace_id && !session.outcome,
      'invalid_state',
      'Only an unfinished worktree session can change its backend',
    );
    // Another backend would carry the user's native session to another provider.
    refuseInPlace(ctx, session, 'A session in the user folder cannot change its backend');
    revision(ctx, c, session);
    requireThat(!nativeTurnBusy(ctx, session), 'invalid_state', 'Change the backend between turns');
    if (input.backend !== null) {
      requireThat(
        !onDevice(session),
        'invalid_input',
        `A session on device ${session.device_id} cannot use a backend, whose key would reach the device command line`,
      );
      backendProfile(ctx, session.runtime, input.backend);
    }
    const { backend_id: _previous, ...rest } = session;
    const next = ctx.store.update(
      'sessions',
      {
        ...rest,
        ...(input.backend !== null ? { backend_id: input.backend } : {}),
        ...(input.model !== undefined
          ? {
              requested_model: input.model,
              reported_model: undefined,
              fast:
                session.fast &&
                sessionModel(ctx, { ...session, requested_model: input.model })?.fast
                  ? (true as const)
                  : undefined,
            }
          : {}),
        ...(input.effort !== undefined ? { requested_effort: input.effort } : {}),
      },
      session.revision,
    );
    ctx.store.event(
      'session.backend_changed',
      next,
      next.project_id,
      {
        backend: input.backend,
        model: input.model ?? null,
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
      },
      cause,
    );
    // The backend is fixed for a native process; the next input resumes it on the new one.
    if (![...ctx.handles.values()].some((h) => h.platform_session_id === session.id)) return next;
    const committed = afterCommit(ctx);
    const completion = Promise.resolve()
      .then(() => {
        if (committed()) releaseIdleConversation(ctx, session);
      })
      .finally(() => ctx.completions.delete(completion));
    ctx.completions.add(completion);
    return next;
  },
};

/** Stores the session's model and effort, and applies them to its live native session once the command commits. */
export function changeModel(
  ctx: ControlContext,
  session: Session,
  model: string,
  effort: EffortLevel | undefined,
  cause: string,
): Session {
  const adapter = sessionAdapter(ctx, session),
    handle = [...ctx.handles.values()].find((h) => h.platform_session_id === session.id);
  // Dropping the reported model lists the chosen one until the runtime reports again.
  const next = ctx.store.update(
    'sessions',
    {
      ...session,
      requested_model: model,
      requested_effort: effort,
      reported_model: undefined,
      fast:
        session.fast && sessionModel(ctx, { ...session, requested_model: model })?.fast
          ? (true as const)
          : undefined,
    },
    session.revision,
  );
  ctx.store.event(
    'session.model_changed',
    next,
    next.project_id,
    { model, effort: effort ?? null },
    cause,
  );
  // Without a live handle, the next native session starts with the stored model.
  if (!handle) return next;
  const committed = afterCommit(ctx);
  const previous = {
    model: session.requested_model,
    effort: session.requested_effort,
    fast: session.fast,
  };
  const completion = Promise.resolve()
    .then(() => {
      if (!committed()) return;
      // An idle process without a setter closes, and the next input resumes it with the new model.
      if (!adapter?.setModel) return releaseIdleConversation(ctx, session);
      return applyModel(
        ctx,
        adapter,
        handle,
        previous,
        model,
        effort,
        cause,
        session.fast !== next.fast ? next.fast === true : undefined,
      );
    })
    .finally(() => ctx.completions.delete(completion));
  ctx.completions.add(completion);
  return next;
}

type PermissionMode = NonNullable<SessionSpec['permission_mode']>;

const READ_ONLY_MODES: readonly PermissionMode[] = ['ask', 'plan'];

/** Reports whether the running command committed, once its transaction has ended. */
export function afterCommit(ctx: ControlContext): () => boolean {
  let rolledBack = false;
  ctx.rollback?.push(() => {
    rolledBack = true;
  });
  return () => !rolledBack;
}

/** Sets the live native mode; a refusal restores the stored mode it replaced. */
export async function applyPermissionMode(
  ctx: ControlContext,
  adapter: HarnessAdapter,
  handle: SessionHandle,
  previous: PermissionMode,
  mode: PermissionMode,
  cause?: string,
): Promise<void> {
  let error: string | undefined;
  try {
    const receipt = await adapter.setPermissionMode!(handle, mode);
    if (!receipt.ok) error = receipt.reason ?? 'Runtime refused the permission mode';
  } catch (thrown) {
    error = String(thrown);
  }
  if (error === undefined) return;
  ctx.store.transaction(() => {
    // A session deleted meanwhile has no mode left to restore.
    const current = ctx.store.get<Session>('sessions', handle.platform_session_id);
    if (!current) return;
    ctx.store.event(
      'session.permission_mode_failed',
      current,
      current.project_id,
      { error },
      cause,
    );
    if ((current.permission_mode ?? 'ask') !== mode) return;
    const restored = ctx.store.update(
      'sessions',
      { ...current, permission_mode: previous },
      current.revision,
    );
    ctx.store.event(
      'session.permission_mode_changed',
      restored,
      restored.project_id,
      { permission_mode: previous },
      cause,
    );
  });
  ctx.changed();
}

export async function applyFastMode(
  ctx: ControlContext,
  adapter: HarnessAdapter,
  handle: SessionHandle,
  previous: boolean,
  fast: boolean,
  cause?: string,
): Promise<void> {
  let error: string | undefined;
  try {
    const receipt = await adapter.setFastMode!(handle, fast);
    if (!receipt.ok) error = receipt.reason ?? 'Runtime refused fast mode';
  } catch (thrown) {
    error = String(thrown);
  }
  if (error === undefined) return;
  ctx.store.transaction(() => {
    const current = ctx.store.get<Session>('sessions', handle.platform_session_id);
    if (!current) return;
    ctx.store.event('session.fast_mode_failed', current, current.project_id, { error }, cause);
    if ((current.fast === true) !== fast) return;
    const restored = ctx.store.update(
      'sessions',
      { ...current, fast: previous ? (true as const) : undefined },
      current.revision,
    );
    ctx.store.event(
      'session.fast_mode_changed',
      restored,
      restored.project_id,
      { fast: previous },
      cause,
    );
  });
  ctx.changed();
}

export async function applyUltracode(
  ctx: ControlContext,
  adapter: HarnessAdapter,
  handle: SessionHandle,
  previous: boolean,
  ultracode: boolean,
  cause?: string,
): Promise<void> {
  let error: string | undefined;
  try {
    const receipt = await adapter.setUltracode!(handle, ultracode);
    if (!receipt.ok) error = receipt.reason ?? 'Runtime refused ultracode';
  } catch (thrown) {
    error = String(thrown);
  }
  if (error === undefined) return;
  ctx.store.transaction(() => {
    const current = ctx.store.get<Session>('sessions', handle.platform_session_id);
    if (!current) return;
    ctx.store.event('session.ultracode_failed', current, current.project_id, { error }, cause);
    if ((current.ultracode === true) !== ultracode) return;
    const restored = ctx.store.update(
      'sessions',
      { ...current, ultracode: previous ? (true as const) : undefined },
      current.revision,
    );
    ctx.store.event(
      'session.ultracode_changed',
      restored,
      restored.project_id,
      { ultracode: previous },
      cause,
    );
  });
  ctx.changed();
}

/** Sets the live native model; a refusal restores the stored model and effort it replaced. */
export async function applyModel(
  ctx: ControlContext,
  adapter: HarnessAdapter,
  handle: SessionHandle,
  previous: { model?: string; effort?: EffortLevel; fast?: true },
  model: string,
  effort: EffortLevel | undefined,
  cause?: string,
  fast?: boolean,
): Promise<void> {
  let error: string | undefined;
  try {
    const receipt =
      fast === undefined
        ? await adapter.setModel!(handle, model, effort)
        : await adapter.setModel!(handle, model, effort, fast);
    if (!receipt.ok) error = receipt.reason ?? 'Runtime refused the model';
  } catch (thrown) {
    error = String(thrown);
  }
  if (error === undefined) return;
  ctx.store.transaction(() => {
    // A session deleted meanwhile has no model left to restore.
    const current = ctx.store.get<Session>('sessions', handle.platform_session_id);
    if (!current) return;
    ctx.store.event('session.model_failed', current, current.project_id, { error }, cause);
    if (current.requested_model !== model || current.requested_effort !== effort) return;
    const restored = ctx.store.update(
      'sessions',
      {
        ...current,
        requested_model: previous.model,
        requested_effort: previous.effort,
        fast: previous.fast,
      },
      current.revision,
    );
    ctx.store.event(
      'session.model_changed',
      restored,
      restored.project_id,
      { model: previous.model ?? null, effort: previous.effort ?? null },
      cause,
    );
  });
  ctx.changed();
}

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

const FILE_LIST_MS = 5000;

/** The last file listing of each searched folder, by path, with the HEAD and index it was read at. */
const fileLists = new Map<string, { key: string; at: number; files: Promise<string[]> }>();

/** The folder's tracked and unignored files; untracked files show FILE_LIST_MS late at most. */
async function listedFiles(cwd: string): Promise<string[]> {
  // An unborn HEAD still prints the index path, then HEAD itself.
  const [index, head] = (
    await runGit(cwd, ['rev-parse', '--git-path', 'index', 'HEAD'], undefined, true)
  ).stdout
    .toString()
    .split('\n');
  const indexed = await stat(path.resolve(cwd, index!)).then(
    (file) => file.mtimeMs,
    () => 0,
  );
  const key = `${head}\0${indexed}`,
    now = Date.now();
  for (const [folder, list] of fileLists)
    if (now - list.at >= FILE_LIST_MS) fileLists.delete(folder);
  const cached = fileLists.get(cwd);
  if (cached?.key === key) return cached.files;
  const files = runGit(
    cwd,
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    undefined,
    true,
  ).then((listed) => {
    requireThat(listed.exit_code === 0, 'workspace_read_failed', 'Files could not be listed');
    return [...new Set(listed.stdout.toString().split('\0').filter(Boolean))];
  });
  fileLists.set(cwd, { key, at: now, files });
  // A failed listing is not kept.
  files.catch(() => fileLists.get(cwd)?.files === files && fileLists.delete(cwd));
  return files;
}

/**
 * Tracked and unignored files of the session's worktree, or of the project's first folder, that
 * match q: file name matches first, then path matches, then paths holding q's characters in order.
 */
export async function filesSearch(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
  sessionId: string | undefined,
  q: string,
): Promise<string[]> {
  ownWorkspaceOnly(ctx, p, projectId, sessionId);
  let cwd = ctx.store.must<Project>('projects', projectId).roots[0]!;
  if (sessionId) {
    const session = ctx.store.must<Session>('sessions', sessionId);
    requireThat(
      session.project_id === projectId,
      'permission_denied',
      'Session belongs to another project',
    );
    if (session.workspace_id)
      cwd = ctx.store.must<Workspace>('workspaces', session.workspace_id).path;
  }
  const files = await listedFiles(cwd);
  const needle = q.toLowerCase();
  if (!needle) return files.slice(0, 50);
  const rank = (file: string): number => {
    const lower = file.toLowerCase();
    if (path.posix.basename(lower).includes(needle)) return 0;
    if (lower.includes(needle)) return 1;
    const wanted = [...needle];
    let next = 0;
    for (const character of lower) if (character === wanted[next]) next++;
    return next === wanted.length ? 2 : 3;
  };
  return files
    .map((file) => ({ file, rank: rank(file) }))
    .filter((match) => match.rank < 3)
    .sort((a, b) => a.rank - b.rank || a.file.length - b.file.length)
    .slice(0, 50)
    .map((match) => match.file);
}
