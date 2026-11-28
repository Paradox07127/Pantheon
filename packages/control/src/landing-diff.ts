import {
  folderWork,
  observeFolder,
  reachableFolderRanges,
  type CommitRange,
} from './folder-changes.js';
import {
  DomainError,
  requireThat,
  type Principal,
  type Session,
  type SessionTurn,
  type Workspace,
} from '@pantheon/domain';
import type { DiffHunk, LandingDiff, LandingDiffFile } from '@pantheon/protocol';
import type { ControlContext } from './context.js';
import { PATCH_BOUND, checkedSource, numstatFiles } from './source-git.js';
import { runGit, type GitResult } from './git.js';

// Lockfiles are not here: a lockfile change can change what gets installed.
const GENERATED = [/(^|\/)dist\//, /\.min\.(js|css)$/];
// Files where indentation or tabs carry meaning.
const WHITESPACE_SENSITIVE = /(^|\/)((GNU)?[Mm]akefile|[^/]*\.(py|ya?ml|mk|sh|bash|zsh))$/;
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function changed(hunk: DiffHunk, sign: '+' | '-'): string[] {
  return hunk.text
    .split('\n')
    .filter((line) => line.startsWith(sign))
    .map((line) => line.slice(1));
}

function markNoise(files: LandingDiffFile[], hunks: DiffHunk[]) {
  const built = files.filter((file) => GENERATED.some((rule) => rule.test(file.path)));
  // Committed build output that changes alone is the change itself.
  const generated = new Set(built.length < files.length ? built.map((f) => f.path) : []);
  const sides = hunks.map((hunk) => {
    const strict = WHITESPACE_SENSITIVE.test(hunk.file);
    const lines = (sign: '+' | '-') =>
      changed(hunk, sign).map((line) => (strict ? line : line.trim()));
    return { strict, added: lines('+'), removed: lines('-') };
  });
  // Only indentation and blank lines: a split or joined line, or space inside one, can change what runs.
  const words = (lines: string[]) => lines.filter((line) => line !== '').join('\n');
  // Blocks that only depart, outside generated files, by their joined lines in hunk order.
  const departing = new Map<string, number[]>();
  sides.forEach((side, index) => {
    if (side.added.length > 0 || generated.has(hunks[index]!.file)) return;
    const key = side.removed.join('\n');
    const same = departing.get(key);
    if (same) same.push(index);
    else departing.set(key, [index]);
  });
  const moving = new Set<number>();
  hunks.forEach((hunk, index) => {
    const { strict, added, removed } = sides[index]!;
    if (generated.has(hunk.file)) hunk.noise = 'generated';
    else if (!strict && added.length + removed.length > 0 && words(added) === words(removed))
      hunk.noise = 'whitespace';
    else if (added.length > 0 && removed.length === 0) {
      // Pairs each arriving block with one unpaired departing block of the same lines in order.
      const from = departing.get(added.join('\n'))?.find((other) => !moving.has(other));
      if (from !== undefined && added.filter((line) => line.trim() !== '').length >= 3) {
        moving.add(from).add(index);
        hunk.noise = 'moved';
        hunks[from]!.noise = 'moved';
      }
    }
  });
}

function failed(): never {
  throw new DomainError('workspace_read_failed', 'Landing diff failed or exceeded its time bound');
}

export interface DiffRange {
  segments?: CommitRange[];
  source: string;
  from_sha: string;
  to_sha: string;
}

function diffRange(range: DiffRange): string[] {
  return ['--find-renames', range.from_sha, range.to_sha, '--'];
}

// --raw gives each file's status; -z keeps paths unquoted. Both lists come in patch order, then a
// NUL and the patch, with no color and fixed prefixes whatever color.ui, diff.noprefix or
// diff.mnemonicPrefix the project sets.
const LISTING = [
  'diff',
  '--raw',
  '--numstat',
  '-z',
  '-p',
  '--no-color',
  '--src-prefix=a/',
  '--dst-prefix=b/',
];

/** The listing and the patch of a LISTING run; no patch when the output ends inside the listing. */
function splitListing(output: Buffer): [Buffer, Buffer | undefined] {
  // Neither list has an empty field, so their first empty one is the NUL before the patch.
  const end = output.indexOf('\0\0');
  return end === -1 ? [output, undefined] : [output.subarray(0, end + 1), output.subarray(end + 2)];
}

/** The files of a `diff --raw --numstat -z` output and the text after its listing. */
export function listedFiles(output: string): { files: LandingDiffFile[]; patch: string } {
  // Raw entries, then numstat entries, then a NUL and the patch.
  const tokens = output.split('\0');
  let index = 0;
  const raw: { letter: string; old_path: string | undefined; file: string }[] = [];
  for (; tokens[index]?.startsWith(':'); index++) {
    const letter = tokens[index]!.split(' ')[4]![0]!;
    const old_path = letter === 'R' ? tokens[++index]! : undefined;
    raw.push({ letter, old_path, file: tokens[++index]! });
  }
  const numstatStart = index;
  for (; /^(\d+|-)\t(\d+|-)\t/.test(tokens[index] ?? ''); index++)
    // A rename leaves the path empty and is followed by the old and the new path.
    if (/^(\d+|-)\t(\d+|-)\t$/.test(tokens[index]!)) index += 2;
  const numstat = tokens.slice(numstatStart, index).join('\0');
  const counts = new Map(
    numstatFiles(Buffer.from(numstat)).map((file) => [file.path, file] as const),
  );
  const files = raw.map(({ letter, old_path, file }): LandingDiffFile => {
    const counted = counts.get(file);
    return {
      path: file,
      ...(letter === 'R' ? { old_path } : {}),
      status:
        letter === 'A'
          ? 'added'
          : letter === 'D'
            ? 'deleted'
            : letter === 'R'
              ? 'renamed'
              : 'modified',
      additions: counted ? counted.additions : null,
      deletions: counted ? counted.deletions : null,
    };
  });
  return { files, patch: tokens.slice(index + 1).join('\0') };
}

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

/** A name as a patch prints it, without the C-style quoting git gives unusual paths. */
function unquoted(name: string): string {
  if (!name.startsWith('"')) return name;
  // Byte by byte: with core.quotePath=false the quoted name keeps raw UTF-8 beside its escapes.
  const quoted = Buffer.from(name.slice(1, -1));
  const bytes: number[] = [];
  for (let i = 0; i < quoted.length; i++) {
    if (quoted[i] !== 0x5c) bytes.push(quoted[i]!);
    else if (/[0-7]/.test(String.fromCharCode(quoted[++i]!))) {
      bytes.push(parseInt(quoted.toString('latin1', i, i + 3), 8));
      i += 2;
    } else bytes.push(ESCAPES[String.fromCharCode(quoted[i]!)] ?? quoted[i]!);
  }
  return Buffer.from(bytes).toString();
}

/** The path of a `--- a/…` or `+++ b/…` patch line, undefined for /dev/null. */
function patchPath(line: string): string | undefined {
  // Git ends a path containing a space with a tab.
  const name = unquoted(line.slice(4).replace(/\t$/, ''));
  return name === '/dev/null' ? undefined : name.slice(2);
}

/** A null patch is a truncated one. */
function landingResult(range: DiffRange, listing: string, patch: string | null): LandingDiff {
  const { files } = listedFiles(listing);
  const paths = new Set(files.map((file) => file.path));
  const truncated = patch === null;
  const hunks: DiffHunk[] = [];
  if (patch !== null) {
    let oldPath: string | undefined;
    let newPath: string | undefined;
    let body: string[] | undefined;
    const bodies: string[][] = [];
    for (const line of patch.split('\n')) {
      if (line.startsWith('diff --git ')) {
        oldPath = newPath = undefined;
        body = undefined;
        continue;
      }
      if (!body && line.startsWith('--- ')) oldPath = patchPath(line);
      if (!body && line.startsWith('+++ ')) newPath = patchPath(line);
      const header = HUNK_HEADER.exec(line);
      if (header) {
        const name = newPath ?? oldPath;
        bodies.push((body = []));
        hunks.push({
          id: `H${hunks.length + 1}`,
          file: name !== undefined && paths.has(name) ? name : failed(),
          header: line,
          old_start: Number(header[1]),
          old_lines: header[2] === undefined ? 1 : Number(header[2]),
          new_start: Number(header[3]),
          new_lines: header[4] === undefined ? 1 : Number(header[4]),
          text: '',
        });
        continue;
      }
      if (body && /^[ +\-\\]/.test(line)) body.push(line);
    }
    hunks.forEach((hunk, index) => (hunk.text = bodies[index]!.join('\n')));
    markNoise(files, hunks);
  }
  return {
    source: range.source,
    from_sha: range.from_sha,
    to_sha: range.to_sha,
    files,
    hunks,
    truncated,
  };
}

// runGit's synchronous bounds: spawnSync's output buffer and its default time limit.
const SYNC_BOUND = { max_buffer: 64 * 1024 * 1024, timeout_ms: 120000 };

/**
 * The committed change from_sha..to_sha in a project source, split into numbered hunks, read within
 * the bounds of a synchronous runGit: output past them fails the read.
 */
export async function rangeDiffWithSyncBounds(
  ctx: ControlContext,
  principal: Principal,
  projectId: string,
  range: DiffRange,
): Promise<LandingDiff> {
  if (range.segments) {
    const files = new Map<string, LandingDiffFile>();
    const hunks: DiffHunk[] = [];
    let truncated = false,
      bytes = 0;
    for (const segment of range.segments) {
      const part = await rangeDiffWithSyncBounds(ctx, principal, projectId, {
        source: range.source,
        ...segment,
      });
      for (const file of part.files) {
        const previous = files.get(file.path);
        files.set(
          file.path,
          previous
            ? {
                ...file,
                additions:
                  file.additions === null || previous.additions === null
                    ? null
                    : previous.additions + file.additions,
                deletions:
                  file.deletions === null || previous.deletions === null
                    ? null
                    : previous.deletions + file.deletions,
              }
            : file,
        );
      }
      for (const hunk of part.hunks) {
        bytes += Buffer.byteLength(hunk.text);
        if (bytes <= PATCH_BOUND) hunks.push({ ...hunk, id: `H${hunks.length + 1}` });
      }
      truncated ||= part.truncated || bytes > PATCH_BOUND;
    }
    return {
      source: range.source,
      from_sha: range.from_sha,
      to_sha: range.to_sha,
      files: [...files.values()],
      hunks: truncated ? [] : hunks,
      truncated,
    };
  }
  const source = checkedSource(ctx, principal, projectId, range.source);
  // Each part keeps the bound it had as a run of its own.
  const diff = await runGit(source, [...LISTING, ...diffRange(range)], undefined, true, {
    max_buffer: 2 * SYNC_BOUND.max_buffer + 1,
    timeout_ms: SYNC_BOUND.timeout_ms,
  });
  if (diff.exit_code !== 0) failed();
  const [listing, patch = Buffer.alloc(0)] = splitListing(diff.stdout);
  if (listing.length > SYNC_BOUND.max_buffer || patch.length > SYNC_BOUND.max_buffer) failed();
  return landingResult(
    range,
    listing.toString(),
    patch.length > PATCH_BOUND ? null : patch.toString(),
  );
}

const HEAD_COMMIT = ['rev-parse', '--verify', 'HEAD^{commit}'];

/** A merged session's recorded range, else the worktree whose HEAD ends the range. */
function rangeStart(ctx: ControlContext, session: Session): DiffRange | Workspace {
  requireThat(session.workspace_id, 'invalid_state', 'Session has no worktree');
  const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id);
  requireThat(
    workspace.kind === 'linked_worktree' || session.in_place?.base_sha,
    'invalid_state',
    'Session works in the user folder and has no committed range',
  );
  if (session.outcome === 'merged') {
    const merged = ctx.store
      .kindEvents(session.project_id, ['session.merged'])
      .findLast((event) => event.aggregate_id === session.id)?.payload as
      { from_sha?: string; to_sha?: string; segments?: CommitRange[] } | undefined;
    if (!merged?.from_sha || !merged.to_sha)
      throw new DomainError('landing_unavailable', 'Session merge recorded no commits');
    return {
      source: workspace.source!,
      from_sha: merged.from_sha,
      to_sha: merged.to_sha,
      ...(merged.segments && { segments: merged.segments }),
    };
  }
  if (workspace.kind !== 'in_place' && !workspace.base_sha)
    throw new DomainError('diff_base_missing', 'Worktree has no base commit');
  return workspace;
}

/**
 * A workbench session's committed range: its recorded merge once merged, else its base commit to
 * its worktree HEAD; heads keeps each worktree's HEAD read for one request.
 */
export async function sessionRangeAsync(
  ctx: ControlContext,
  session: Session,
  heads = new Map<string, Promise<GitResult>>(),
): Promise<DiffRange> {
  if (session.in_place && !session.outcome) await observeFolder(ctx, session, 'read');
  const start = rangeStart(ctx, session);
  if ('from_sha' in start) return start;
  let head = heads.get(start.path);
  if (!head) heads.set(start.path, (head = runGit(start.path, HEAD_COMMIT, undefined, true)));
  const result = await head;
  if (result.exit_code !== 0)
    throw new DomainError(
      'workspace_unavailable',
      'Workspace directory is missing or not a Git repository',
    );
  const tip = result.stdout.toString().trim();
  if (start.kind === 'in_place') {
    const ranges = await reachableFolderRanges(start.path, folderWork(ctx, session.id).ranges, tip);
    return {
      source: start.source!,
      from_sha: ranges[0]?.from_sha ?? session.in_place!.base_sha!,
      to_sha: ranges.at(-1)?.to_sha ?? session.in_place!.base_sha!,
      ...(ranges.length > 1 || ranges[0]?.include_merged ? { segments: ranges } : {}),
    };
  }
  return { source: start.source!, from_sha: start.base_sha!, to_sha: tip };
}

/**
 * A workbench session's goal: its title and the start of each user turn since its last landing,
 * the first and the latest four; its first turn when none is left.
 */
export function sessionGoal(ctx: ControlContext, session: Session): string {
  const turns = ctx.store
    .list<SessionTurn>('session_turns')
    .filter((turn) => turn.session_id === session.id);
  const landed = ctx.store
    .kindEvents(session.project_id, ['session.merged'])
    .findLast((event) => event.aggregate_id === session.id);
  const since = landed
    ? new Set(
        ctx.store
          .kindEventsSince(session.project_id, ['turn.queued'], landed.created_at)
          .filter((event) => event.sequence > landed.sequence)
          .map((event) => event.aggregate_id),
      )
    : undefined;
  const asked = turns.filter(
    (turn) =>
      (!since || since.has(turn.id)) &&
      turn.origin !== 'notice' &&
      turn.origin !== 'tracker' &&
      !turn.rolled_back,
  );
  const inputs = (asked.length ? asked : turns.slice(0, 1)).map((turn) =>
    turn.input.slice(0, 2000),
  );
  const kept = inputs.length > 5 ? [inputs[0]!, ...inputs.slice(-4)] : inputs;
  return [session.title ?? '', ...(kept.length ? kept : [''])].join('\n');
}
