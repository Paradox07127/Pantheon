import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { nativeEnvironment, realpathOr } from '@pantheon/adapters';
import {
  DomainError,
  hash,
  requireThat,
  type GateFailureClass,
  type Project,
  type LandingItem,
  type Session,
  type Workspace,
} from '@pantheon/domain';
import { rootOf, type ControlContext } from './context.js';
import { inheritedEnvAllowlist } from './native-session.js';
import {
  copyCandidateDependencies,
  runValidationCommand,
  type ValidationResult,
} from './validation-executor.js';
import { gitFailure, nulList, retryingIndexLock, runGit } from './git.js';
import { git, type GitCall } from './source-git.js';
import { isAncestor } from './merge-preview.js';
import { workflowPolicy } from './workflow-policy.js';
import { recordGateSignals } from './signals.js';
import { onDevice } from './remote-workspace.js';
import { forgetWorktreeReads } from './workbench-worktree-reads.js';

export type GateCommands = NonNullable<Project['gates']>[string];
export type LandingProgress = NonNullable<NonNullable<Session['merge']>['landing']>;

export const segments = (target: string) =>
  target.split('/').filter((segment) => segment && segment !== '.');
export function overlaps(a: string, b: string): boolean {
  const left = segments(a),
    right = segments(b);
  return left
    .slice(0, Math.min(left.length, right.length))
    .every((segment, index) => segment === right[index]);
}

export interface LandingOwner {
  key: string;
  projectId: string;
  cancelled(): boolean;
  event(
    kind: 'gate_started' | 'gate_step_checked' | 'gate_checked',
    payload: Record<string, unknown>,
  ): void;
  session_id?: string;
  progress?: { saved?: LandingProgress; save(progress: LandingProgress): void };
  beforeLand?(): boolean;
  allowGateChange?: boolean;
  byBot?: boolean;
  allowedGateFiles?: Record<string, string>;
  squashedTip?: string;
  expectedTarget?: string;
  expectedSource?: { ref: string; sha: string };
}

export const gateArgv = (commands: GateCommands | undefined) =>
  JSON.stringify(
    commands?.map((command) =>
      command.skippable ? { argv: command.argv, skippable: true } : command.argv,
    ) ?? [],
  );

const gateKey = (ctx: ControlContext, projectId: string, commands: GateCommands | undefined) =>
  JSON.stringify({
    argv: gateArgv(commands),
    timeouts: commands?.map((command) => command.timeout_ms ?? null) ?? [],
    settings: hash({
      env: ctx.store.must<Project>('projects', projectId).env ?? {},
      runner: workflowPolicy(ctx, projectId).gate_runner,
    }),
  });

export function projectGateCommands(project: Project, root: string): GateCommands | undefined {
  return project.gates?.[root]?.filter((command) => command.enabled !== false);
}

export function gateCommands(
  ctx: ControlContext,
  project: Project,
  workspace: Workspace,
  session: Session,
): GateCommands | undefined {
  const folder = workspace.source ? rootOf(project, [workspace.source]) : undefined;
  return folder ? projectGateCommands(project, folder) : undefined;
}

function failureClass(result: ValidationResult): GateFailureClass | undefined {
  if (result.timedOut || (result.exit_code === null && result.error) || result.signal)
    return 'environment';
  return result.exit_code === 0 ? undefined : 'code';
}

type GateRunner = Pick<LandingOwner, 'projectId' | 'cancelled'>;

const GATE_SLOTS = 2;
const gateSlots = new WeakMap<ControlContext, { running: number; waiting: (() => void)[] }>();

async function inGateSlot<T>(
  ctx: ControlContext,
  cancelled: () => boolean,
  run: () => Promise<T>,
): Promise<T | undefined> {
  let slots = gateSlots.get(ctx);
  if (!slots) gateSlots.set(ctx, (slots = { running: 0, waiting: [] }));
  const held = slots;
  if (held.running < GATE_SLOTS) held.running++;
  else {
    const granted = await new Promise<boolean>((resolve) => {
      const grant = () => {
        clearInterval(poll);
        resolve(true);
      };
      const poll = setInterval(() => {
        if (!ctx.closing && !cancelled()) return;
        clearInterval(poll);
        held.waiting.splice(held.waiting.indexOf(grant), 1);
        resolve(false);
      }, 50);
      held.waiting.push(grant);
    });
    if (!granted) return;
  }
  try {
    return await run();
  } finally {
    const next = held.waiting.shift();
    if (next) next();
    else held.running--;
  }
}

async function runGateCommand(
  ctx: ControlContext,
  owner: GateRunner,
  key: string,
  command: GateCommands[number],
  candidate: string,
): Promise<NonNullable<LandingItem['gate_results']>[number] | undefined> {
  const result = await inGateSlot(ctx, owner.cancelled, () => {
    const project = ctx.store.must<Project>('projects', owner.projectId);
    return runValidationCommand({
      ctx,
      key,
      argv: command.argv,
      cwd: candidate,
      env: {
        ...project.env,
        ...nativeEnvironment(inheritedEnvAllowlist(project)),
        pnpm_config_verify_deps_before_run: 'false',
      },
      timeoutMs: command.timeout_ms ?? 1200000,
      cancelled: owner.cancelled,
    });
  });
  if (!result) return;
  const failure = failureClass(result);
  return Object.assign(
    {
      state: failure
        ? command.skippable
          ? ('skipped' as const)
          : ('failed' as const)
        : ('passed' as const),
      ...(failure && command.skippable
        ? {
            reason: (result.error ?? result.tail) || (result.timedOut ? 'timeout' : 'cannot_start'),
          }
        : {}),
      name: command.name,
      argv: command.argv,
      exit_code: result.exit_code,
      duration_ms: result.duration_ms,
      timed_out: result.timedOut,
      output: (result.error ?? result.tail).slice(-4000),
      ...(result.tests ? { tests: result.tests } : {}),
      ...(failure ? { failure_class: failure } : {}),
    },
    { stopped: result.stopped },
  );
}

export const gateFailed = (result: NonNullable<LandingItem['gate_results']>[number]): boolean =>
  result.state !== 'skipped' && (result.exit_code !== 0 || result.timed_out);

const sourceMerges = new WeakMap<ControlContext, Map<string, Promise<void>>>();

export function afterSourceLandings(
  ctx: ControlContext,
  source: string,
  run: () => Promise<void>,
): Promise<void> {
  let queue = sourceMerges.get(ctx);
  if (!queue) sourceMerges.set(ctx, (queue = new Map()));
  const completion: Promise<void> = (queue.get(source) ?? Promise.resolve())
    .catch(() => {})
    .then(() => run())
    .finally(() => {
      if (queue.get(source) === completion) queue.delete(source);
      ctx.completions.delete(completion);
      if (!ctx.closing) ctx.changed();
    });
  queue.set(source, completion);
  ctx.completions.add(completion);
  void completion.catch(() => {});
  return completion;
}

const STEP: GitCall = { failure: (result) => new Error(gitFailure(result)), trim: true };

export function gitOperationInProgress(gitDir: string) {
  for (const [marker, operation] of [
    ['rebase-merge', 'rebase'],
    ['rebase-apply', 'rebase'],
    ['MERGE_HEAD', 'merge'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['REVERT_HEAD', 'revert'],
  ] as const)
    if (existsSync(path.join(gitDir, marker))) return operation;
  const todo = path.join(gitDir, 'sequencer', 'todo');
  if (existsSync(todo)) {
    const [command] = readFileSync(todo, 'utf8').split(' ', 1);
    if (command === 'pick') return 'cherry-pick';
    if (command === 'revert') return 'revert';
  }
}

const AGENT_CONFIGURATION = ['.claude', '.codex', '.mcp.json'];

export const agentConfiguration = (changed: string[]): string[] =>
  changed.filter((file) => AGENT_CONFIGURATION.some((entry) => within(file, entry)));

const MANIFESTS: Record<string, string[]> = {
  pnpm: ['package.json'],
  npm: ['package.json'],
  yarn: ['package.json'],
  bun: ['package.json'],
  make: ['Makefile', 'makefile', 'GNUmakefile'],
  just: ['justfile', 'Justfile', '.justfile'],
};

const testFile = (file: string) =>
  segments(file).includes('tests') || /\.(test|spec)\./.test(path.posix.basename(file));

export async function botGateFiles(
  cwd: string,
  range: string,
  changed: string[],
  commands: GateCommands | undefined,
): Promise<string[]> {
  const manifests = new Set(
    (commands ?? []).flatMap(
      (command) => MANIFESTS[path.basename(command.argv[0]?.trim().split(/\s+/)[0] ?? '')] ?? [],
    ),
  );
  const deleted = nulList(
    await git(
      cwd,
      ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=D', range, '--'],
      {},
      STEP,
    ),
  );
  return [
    ...changed.filter((file) => manifests.has(path.posix.basename(file))),
    ...deleted.filter(testFile),
  ];
}

async function changedPaths(cwd: string, parent: string, candidate: string): Promise<string[]> {
  const fields = (
    await git(
      cwd,
      ['diff', '--name-status', '-z', '-M', `${parent}...${candidate}`, '--'],
      {},
      STEP,
    )
  ).split('\0');
  const paths: string[] = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index++];
    if (!status) continue;
    const count = /^[RC]/.test(status) ? 2 : 1;
    paths.push(...fields.slice(index, index + count));
    index += count;
  }
  return [...new Set(paths)];
}

async function changedTracked(candidate: string, commit: string, index: string): Promise<string> {
  const run = async (args: string[]) => {
    const result = await runGit(candidate, args, undefined, true, {
      env: { GIT_INDEX_FILE: index },
    });
    if (result.exit_code !== 0) throw new Error(gitFailure(result));
    return result.stdout.toString().trim();
  };
  await run(['read-tree', commit]);
  return run(['status', '--porcelain=v1', '--untracked-files=no']);
}

export async function gateFiles(
  cwd: string,
  commits: string[],
  commands: GateCommands | undefined,
): Promise<string[]> {
  const words = new Set(
    (commands ?? [])
      .flatMap((command) => command.argv)
      .flatMap((argument) => [
        argument,
        ...argument
          .split(/\s+/)
          .flatMap((word) =>
            word.includes('=') ? [word, word.slice(word.indexOf('=') + 1)] : [word],
          )
          .map((word) => word.replace(/^['"]+|['";]+$/g, '')),
      ])
      .map((word) => path.posix.normalize(word))
      .filter(
        (word) =>
          word !== '.' && word !== '..' && !word.startsWith('../') && !path.posix.isAbsolute(word),
      ),
  );
  if (!words.size) return [];
  const listed = await Promise.all(
    commits.map((commit) =>
      git(
        cwd,
        ['--literal-pathspecs', 'ls-tree', '-r', '-z', '--name-only', commit, '--', ...words],
        {},
        STEP,
      ),
    ),
  );
  return [
    ...new Set(listed.flatMap((files) => files.split('\0')).filter((file) => words.has(file))),
  ];
}

export async function changedGateFiles(
  project: Project,
  source: string,
  cwd: string,
  commits: string[],
  changed: string[],
  commands: GateCommands | undefined,
): Promise<string[]> {
  const listed = project.protected_paths?.[rootOf(project, [source]) ?? ''] ?? [],
    named = await gateFiles(cwd, commits, commands);
  return changed.filter(
    (file) => named.includes(file) || listed.some((entry) => inScope(file, entry)),
  );
}

export const inScope = (file: string, entry: string): boolean =>
  within(file, entry) || path.posix.matchesGlob(file, entry);

async function blobIds(
  cwd: string,
  commit: string,
  files: string[],
): Promise<Record<string, string>> {
  const ids: Record<string, string> = Object.fromEntries(files.map((file) => [file, '']));
  const listed = await git(
    cwd,
    ['--literal-pathspecs', 'ls-tree', '-r', '-z', commit, '--', ...files],
    {},
    STEP,
  );
  for (const entry of nulList(listed)) {
    const tab = entry.indexOf('\t');
    const [mode, , id] = entry.slice(0, tab).split(' ');
    ids[entry.slice(tab + 1)] = `${mode} ${id}`;
  }
  return ids;
}

const sameBlobs = (blobs: Record<string, string>, allowed: Record<string, string> | undefined) =>
  !!allowed &&
  Object.keys(allowed).length === Object.keys(blobs).length &&
  Object.entries(blobs).every(([file, id]) => allowed[file] === id);

function within(file: string, entry: string): boolean {
  const inner = segments(file),
    outer = segments(entry);
  return outer.length <= inner.length && outer.every((segment, index) => segment === inner[index]);
}

async function sourceGitEnv(source: string): Promise<NodeJS.ProcessEnv | undefined> {
  const located = await runGit(
    source,
    ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel'],
    undefined,
    true,
  );
  if (located.error?.startsWith('sandbox_path_replaced')) return undefined;
  if (located.exit_code !== 0) throw new Error(gitFailure(located));
  const [gitDir = '', commonDir = '', workTree = ''] = located.stdout.toString().trim().split('\n');
  if (commonDir !== gitDir && path.dirname(gitDir) !== path.join(commonDir, 'worktrees'))
    return undefined;
  return {
    GIT_DIR: gitDir,
    GIT_COMMON_DIR: commonDir,
    GIT_WORK_TREE: workTree,
    GIT_ALLOW_PROTOCOL: 'file',
  };
}

export async function sourceCommitter(
  source: string,
): Promise<{ name: string; email: string } | undefined> {
  const read = (key: string) =>
    promisify(execFile)('git', ['config', '--get', key], { cwd: source, timeout: 120000 }).then(
      ({ stdout }) => stdout.trim(),
      () => '',
    );
  const [name, email] = await Promise.all([read('user.name'), read('user.email')]);
  return name && email ? { name, email } : undefined;
}

export async function gateTemporary(ctx: ControlContext): Promise<string> {
  const gates = ctx.workspaceRoot ? path.join(ctx.workspaceRoot, '.gates') : os.tmpdir();
  await mkdir(gates, { recursive: true, mode: 0o700 });
  return mkdtemp(path.join(gates, 'pantheon-gate-'));
}

async function cloneCandidate(
  ctx: ControlContext,
  repository: string,
  source: string,
  commit: string,
  temporary: string,
  cancelled: () => boolean,
): Promise<string | undefined> {
  const candidate = path.join(temporary, 'repository');
  const clone = () =>
    git(temporary, ['clone', '--no-hardlinks', '--quiet', '--', repository, candidate], {}, STEP);
  await clone().catch(async (error: Error) => {
    if (!error.message.includes('failed to copy file')) throw error;
    await rm(candidate, { recursive: true, force: true });
    await clone();
  });
  await git(candidate, ['checkout', '--quiet', '--detach', commit], {}, STEP);
  return (await copyCandidateDependencies(ctx, source, candidate, cancelled))
    ? candidate
    : undefined;
}

export async function runChecked(
  ctx: ControlContext,
  owner: GateRunner,
  key: string,
  command: GateCommands[number],
  candidate: string,
  commit: string,
  temporary: string,
) {
  const result = await runGateCommand(ctx, owner, key, command, candidate);
  if (!result || ctx.closing || owner.cancelled()) return;
  const changed = await changedTracked(candidate, commit, path.join(temporary, 'index'));
  if (changed)
    Object.assign(result, {
      exit_code: null,
      state: 'failed',
      failure_class: 'code',
      output:
        `The command changed tracked files of the candidate, so it did not check the commit:\n${changed}`.slice(
          0,
          4000,
        ),
    });
  return result;
}

export async function checkGates(
  ctx: ControlContext,
  owner: LandingOwner,
  workspace: Workspace,
  source: string,
  commands: GateCommands,
  commit: string,
  previous: NonNullable<LandingItem['gate_results']> = [],
): Promise<NonNullable<LandingItem['gate_results']> | undefined> {
  commands = commands.filter((command) => command.enabled !== false);
  const policy = workflowPolicy(ctx, owner.projectId);
  const session = owner.session_id
    ? ctx.store.must<Session>('sessions', owner.session_id)
    : undefined;
  requireThat(
    policy.gate_runner !== 'session' || !session || !onDevice(session),
    'unsupported_capability',
    'Remote session gates cannot return bounded command exit codes',
  );
  const results: NonNullable<LandingItem['gate_results']> = [];
  if (ctx.closing || owner.cancelled()) return;
  const temporary = await gateTemporary(ctx);
  try {
    const inSession = policy.gate_runner === 'session' && !!session;
    const key = `gate-process:${owner.key}:${workspace.id}`;
    const candidate = inSession
      ? workspace.path
      : await cloneCandidate(ctx, workspace.path, source, commit, temporary, owner.cancelled);
    if (!candidate) return;
    owner.event('gate_started', {
      workspace_id: workspace.id,
      candidate_path: candidate,
      commit,
      check_spec_hash: hash(commands),
      commands,
    });
    const run = (command: GateCommands[number]) =>
      runChecked(ctx, owner, key, command, candidate, commit, temporary);
    for (const [index, command] of commands.entries()) {
      if (ctx.closing || owner.cancelled()) return;
      const kept = inSession ? previous[index] : undefined;
      if (kept && (kept.state === 'skipped' || (kept.exit_code === 0 && !kept.timed_out))) {
        results.push({ ...kept, carried: true });
        owner.event('gate_step_checked', {
          workspace_id: workspace.id,
          results: [...results],
          total: commands.length,
        });
        continue;
      }
      let result = await run(command);
      if (
        result?.failure_class === 'environment' ||
        (result?.state === 'failed' && policy.gate_on_fail === 'retry')
      ) {
        const codeFailure = result.failure_class !== 'environment';
        result = await run(command);
        if (codeFailure && result?.state === 'passed') result.passed_after_code_failure = true;
      }
      if (!result) return;
      results.push(result);
      owner.event('gate_step_checked', {
        workspace_id: workspace.id,
        results: [...results],
        total: commands.length,
      });
      if (gateFailed(result)) break;
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  if (ctx.closing || owner.cancelled()) return;
  const checked = {
    workspace_id: workspace.id,
    commit,
    check_spec_hash: hash(commands),
    results,
  };
  if (session)
    ctx.store.transaction(() => {
      owner.event('gate_checked', checked);
      recordGateSignals(ctx, owner.projectId, `session:${session.id}`, commit, results);
    });
  else owner.event('gate_checked', checked);
  forgetWorktreeReads(workspace.id);
  return results;
}

type GateResults = NonNullable<LandingItem['gate_results']>;

export function sessionGateResults(
  ctx: ControlContext,
  projectId: string,
  sessionId: string,
  commit: string,
): GateResults | undefined {
  const row = ctx.store
    .statement(
      "SELECT payload->'$.results' AS results FROM events INDEXED BY events_project_kind WHERE project_id=? AND kind='session.gate_checked' AND aggregate_id=? AND payload->>'$.commit'=? ORDER BY sequence DESC LIMIT 1",
    )
    .get(projectId, sessionId, commit) as { results: string | null } | undefined;
  return row?.results ? (JSON.parse(row.results) as GateResults) : undefined;
}

function savedGateResults(
  ctx: ControlContext,
  owner: LandingOwner,
  workspaceId: string,
  candidate: string,
): GateResults | undefined {
  if (owner.session_id)
    return sessionGateResults(ctx, owner.projectId, owner.session_id, candidate);
  const row = ctx.store
    .statement(
      "SELECT data->'$.gate_results' AS results FROM landings WHERE data->>'$.workspace_id'=?",
    )
    .get(workspaceId) as { results: string | null } | undefined;
  return row?.results ? (JSON.parse(row.results) as GateResults) : undefined;
}

type BaselineResult = Pick<GateResults[number], 'name' | 'tests'>;

const BASELINE_RECORDS = 50;

export function recordGateBaseline(
  ctx: ControlContext,
  entity: { id: string; revision: number },
  projectId: string,
  root: string,
  branch: string,
  results: GateResults | undefined,
  commands: GateCommands | undefined,
): void {
  const counted: BaselineResult[] = (results ?? [])
    .filter((result) => commands?.some((command) => command.name === result.name))
    .map(({ name, tests }) => (tests ? { name, tests } : { name }));
  if (counted.length)
    ctx.store.event('project.gate_baseline', entity, projectId, {
      root: realpathOr(root, root),
      branch,
      results: counted,
    });
}

export function droppedTests(
  ctx: ControlContext,
  projectId: string,
  root: string,
  branch: string | null | undefined,
  results: GateResults | undefined,
): string | undefined {
  if (!branch || !results?.length) return;
  const baselines = (
    ctx.store
      .statement(
        "SELECT payload->'$.results' AS results FROM events INDEXED BY events_project_kind WHERE project_id=? AND kind='project.gate_baseline' AND payload->>'$.root'=? AND payload->>'$.branch'=? ORDER BY sequence DESC LIMIT ?",
      )
      .all(projectId, realpathOr(root, root), branch, BASELINE_RECORDS) as { results: string }[]
  ).map((row) => JSON.parse(row.results) as BaselineResult[]);
  for (const [index, result] of results.entries()) {
    const same = (gate: BaselineResult) => gate.name === result.name,
      occurrence = results.slice(0, index).filter(same).length;
    const before = baselines
        .map((baseline) => baseline.filter(same)[occurrence])
        .find((gate) => gate !== undefined)?.tests,
      after = result.tests;
    if (before && after && (after.passed < before.passed || after.skipped > before.skipped))
      return `tests_dropped: ${result.name}: passed ${before.passed}→${after.passed}, skipped ${before.skipped}→${after.skipped}`;
  }
}

export async function landWorkspace(
  ctx: ControlContext,
  owner: LandingOwner,
  workspace: Workspace,
  target?: string,
  commands?: GateCommands,
  onto?: string,
): Promise<LandingItem | undefined> {
  const item: LandingItem = {
    workspace_id: workspace.id,
    source: workspace.source ?? workspace.path,
    state: 'blocked',
  };
  if (!target) return { ...item, reason: 'artifact_commit_missing' };
  if (ctx.closing) return;
  if (owner.cancelled()) return { ...item, reason: 'cancelled' };
  const lease = `landing:${owner.key}`,
    leased = !!commands?.length || !!onto;
  const available = ctx.store.transaction(() => {
    const current = ctx.store.must<Workspace>('workspaces', workspace.id);
    if (current.owner !== 'none' && current.owner !== lease) return false;
    if (leased)
      ctx.store.update(
        'workspaces',
        { ...current, owner: lease, ownership_epoch: current.ownership_epoch + 1 },
        current.revision,
      );
    return true;
  });
  if (!available) return { ...item, reason: 'workspace_owned' };
  let resumed: LandingProgress | undefined;
  let sourceEnv: NodeJS.ProcessEnv | undefined;
  const deliveryRefs = async (head: string): Promise<string | undefined> => {
    if (!owner.expectedTarget) return;
    if (head === owner.progress?.saved?.candidate) return;
    if (head !== owner.expectedTarget) return 'delivery_target_changed';
    const expected = owner.expectedSource!;
    const source = await runGit(
      item.source,
      ['rev-parse', '--verify', '--quiet', '--end-of-options', `${expected.ref}^{commit}`],
      undefined,
      true,
      { env: sourceEnv },
    );
    if (source.exit_code !== 0 || source.stdout.toString().trim() !== expected.sha)
      return 'delivery_source_changed';
  };
  try {
    try {
      const gitDir = await git(workspace.path, ['rev-parse', '--absolute-git-dir'], {}, STEP);
      if (gitOperationInProgress(gitDir) === 'rebase')
        return { ...item, reason: 'rebase_interrupted' };
      if (await git(workspace.path, ['status', '--porcelain=v1', '--untracked-files=no'], {}, STEP))
        return { ...item, reason: 'clone_dirty' };
      if (target === workspace.base_sha) return { ...item, state: 'no_changes' };
      sourceEnv = await sourceGitEnv(item.source);
      if (!sourceEnv) return { ...item, reason: 'sandbox_path_replaced' };
      if (workspace.source_branch !== undefined) {
        const checkedOut = await runGit(
          item.source,
          ['symbolic-ref', '--quiet', '--short', 'HEAD'],
          undefined,
          true,
          { env: sourceEnv },
        );
        if (checkedOut.stdout.toString().trim() !== workspace.source_branch)
          return { ...item, reason: 'target_branch_changed' };
      }
      const fetchBase = (commit: string, ref?: string) =>
        git(
          workspace.path,
          [
            'fetch',
            '--no-tags',
            '--no-prune',
            '--no-write-fetch-head',
            '--no-recurse-submodules',
            '--no-auto-maintenance',
            '--',
            item.source,
            ref ? `+${commit}:${ref}` : commit,
          ],
          {},
          STEP,
        );
      let sourceHead: string | undefined;
      if (!onto && commands?.length) {
        sourceHead = await git(
          item.source,
          ['rev-parse', '--verify', 'HEAD^{commit}'],
          { env: sourceEnv },
          STEP,
        );
        const stale = await deliveryRefs(sourceHead);
        if (stale) return { ...item, reason: stale };
        await fetchBase(sourceHead);
        if (!(await isAncestor(workspace.path, sourceHead, target))) onto = sourceHead;
      }
      const landsOn =
        onto ??
        sourceHead ??
        (await git(
          item.source,
          ['rev-parse', '--verify', 'HEAD^{commit}'],
          { env: sourceEnv },
          STEP,
        ));
      if (landsOn !== sourceHead) await fetchBase(landsOn);
      const landsFrom = onto && owner.squashedTip ? owner.squashedTip : landsOn;
      const changed = await changedPaths(workspace.path, landsFrom, target);
      const configuration = agentConfiguration(changed);
      if (configuration.length)
        return Object.assign({ ...item, reason: 'protected_paths' }, { conflicts: configuration });
      const guarded = [
        ...new Set([
          ...(await changedGateFiles(
            ctx.store.must<Project>('projects', owner.projectId),
            item.source,
            workspace.path,
            [landsFrom, target],
            changed,
            commands,
          )),
          ...(owner.byBot
            ? await botGateFiles(workspace.path, `${landsFrom}...${target}`, changed, commands)
            : []),
        ]),
      ];
      const guardedBlobs = guarded.length
        ? await blobIds(workspace.path, target, guarded)
        : undefined;
      if (
        guardedBlobs &&
        !owner.allowGateChange &&
        !sameBlobs(guardedBlobs, owner.allowedGateFiles)
      )
        return Object.assign({ ...item, reason: 'gate_files_changed' }, { conflicts: guarded });
      if (
        onto &&
        (await git(
          workspace.path,
          ['rev-list', '--merges', `${owner.squashedTip ?? onto}..${target}`],
          {},
          STEP,
        ))
      )
        return { ...item, reason: 'merge_commits' };
      if (onto) {
        const committer = await sourceCommitter(item.source);
        if (!committer) return { ...item, reason: 'committer_unknown' };
        await git(workspace.path, ['checkout', '--quiet', '--detach', target], {}, STEP);
        await fetchBase(onto, `refs/pantheon/landing-base/${owner.key}/${workspace.id}`);
        const rebase = await runGit(
          workspace.path,
          [
            'rebase',
            '--quiet',
            '--no-update-refs',
            ...(owner.squashedTip ? ['--onto', onto, owner.squashedTip] : [onto]),
          ],
          undefined,
          true,
          {
            env: {
              GIT_COMMITTER_NAME: committer.name,
              GIT_COMMITTER_EMAIL: committer.email,
              GIT_COMMITTER_DATE: new Date().toISOString(),
            },
          },
        );
        if (rebase.exit_code !== 0) {
          const conflicts = await git(
            workspace.path,
            ['diff', '--name-only', '--diff-filter=U'],
            {},
            STEP,
          );
          if (!conflicts) {
            await runGit(workspace.path, ['rebase', '--abort'], undefined, true);
            throw new Error(gitFailure(rebase));
          }
          await git(workspace.path, ['rebase', '--abort'], {}, STEP);
          const files = conflicts.split('\n');
          const commits = await git(
            workspace.path,
            [
              '--literal-pathspecs',
              'log',
              '--format=%H %s',
              '--max-count=5',
              `${target}..${onto}`,
              '--',
              ...files,
            ],
            {},
            STEP,
          );
          const lines = commits ? commits.split('\n') : [];
          return Object.assign(
            { ...item, reason: 'rebase_conflict' },
            { conflicts: files },
            lines.length
              ? {
                  conflict_commits: lines.map((line) => line.slice(line.indexOf(' ') + 1)),
                  conflict_shas: lines.map((line) => line.slice(0, line.indexOf(' '))),
                }
              : {},
          );
        }
        item.rebased_from = target;
        target = await git(workspace.path, ['rev-parse', 'HEAD'], {}, STEP);
        ctx.store.transaction(() => {
          const current = ctx.store.must<Workspace>('workspaces', workspace.id);
          ctx.store.update('workspaces', { ...current, base_sha: onto }, current.revision);
        });
        forgetWorktreeReads(workspace.id);
      }
      const saved = owner.progress?.saved;
      resumed =
        saved?.candidate === target && saved.gate_argv === gateKey(ctx, owner.projectId, commands)
          ? saved
          : undefined;
      if (commands?.length && !resumed) {
        item.to_sha = target;
        if ((await git(workspace.path, ['rev-parse', 'HEAD'], {}, STEP)) !== target)
          await git(workspace.path, ['checkout', '--quiet', '--detach', target], {}, STEP);
        const results = await checkGates(ctx, owner, workspace, item.source, commands, target);
        if (!results) return ctx.closing ? undefined : { ...item, reason: 'cancelled' };
        item.gate_results = results;
        if (results.some(gateFailed))
          return Object.assign(
            { ...item, reason: 'gate_failed' },
            guardedBlobs
              ? {
                  allowed_gate_files: await blobIds(
                    workspace.path,
                    target,
                    Object.keys(guardedBlobs),
                  ),
                }
              : {},
          );
      }
    } finally {
      if (leased)
        ctx.store.transaction(() => {
          const current = ctx.store.must<Workspace>('workspaces', workspace.id);
          if (current.owner === lease)
            ctx.store.update(
              'workspaces',
              { ...current, owner: 'none', ownership_epoch: current.ownership_epoch + 1 },
              current.revision,
            );
        });
    }
    const branch = await runGit(
      item.source,
      ['symbolic-ref', '--quiet', '--short', 'HEAD'],
      undefined,
      true,
      { env: sourceEnv },
    );
    if (branch.exit_code === 1) return { ...item, reason: 'detached_head' };
    if (branch.exit_code !== 0) throw new Error(gitFailure(branch));
    item.branch = branch.stdout.toString().trim();
    if (workspace.source_branch !== undefined && item.branch !== workspace.source_branch)
      return { ...item, reason: 'target_branch_changed' };
    if (!owner.allowGateChange) {
      const dropped = droppedTests(
        ctx,
        owner.projectId,
        item.source,
        item.branch,
        item.gate_results ??
          (resumed ? savedGateResults(ctx, owner, workspace.id, target) : undefined),
      );
      if (dropped) return { ...item, reason: dropped };
    }
    const head = await git(
      item.source,
      ['rev-parse', '--verify', 'HEAD^{commit}'],
      { env: sourceEnv },
      STEP,
    );
    const stale = await deliveryRefs(head);
    if (stale) return { ...item, reason: stale };
    item.from_sha = resumed?.branch === item.branch ? resumed.from_sha : head;
    item.to_sha = target;
    await git(
      item.source,
      [
        'fetch',
        '--no-tags',
        '--no-prune',
        '--no-write-fetch-head',
        '--no-recurse-submodules',
        '--no-auto-maintenance',
        '--',
        workspace.path,
        `+${target}:refs/pantheon/landing/${owner.key}/${workspace.id}`,
      ],
      { env: sourceEnv },
      STEP,
    );
    if (!(await isAncestor(item.source, head, target, sourceEnv))) {
      if (await isAncestor(item.source, target, head, sourceEnv))
        return { ...item, state: 'landed' };
      return landWorkspace(ctx, owner, workspace, item.rebased_from ?? target, commands, head);
    }
    if (ctx.closing) return;
    if (owner.cancelled()) return { ...item, reason: 'cancelled' };
    owner.progress?.save({
      stage: 'gated',
      candidate: target,
      branch: item.branch,
      from_sha: item.from_sha,
      gate_argv: gateKey(ctx, owner.projectId, commands),
    });
    if (owner.beforeLand && !owner.beforeLand()) return;
    const fastForward = [
      'merge',
      '--ff-only',
      '--no-overwrite-ignore',
      '--no-autostash',
      '--',
      target,
    ];
    const merge = await retryingIndexLock(
      () => runGit(item.source, fastForward, undefined, true, { env: sourceEnv }),
      (result) => (result.exit_code === 0 ? '' : result.stderr.toString()),
    );
    if (merge.exit_code !== 0) {
      if (
        /would be overwritten by merge|not uptodate\. Cannot merge/i.test(merge.stderr.toString())
      )
        return { ...item, reason: 'local_changes' };
      throw new Error(gitFailure(merge));
    }
    return { ...item, state: 'landed' };
  } catch (error) {
    if (error instanceof DomainError && error.code === 'dependency_folder_skipped')
      return { ...item, reason: error.code };
    return { ...item, reason: `git_failed: ${(error as Error).message.split('\n')[0]}` };
  }
}
