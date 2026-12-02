import { lstatSync } from 'node:fs';
import path from 'node:path';
import { DomainError, type AgentEvent, type Session, type Workspace } from '@pantheon/domain';
import { gitFolderAsync, type ControlContext } from './context.js';
import { globalExcludes } from './checkpoint.js';
import { mergeBase } from './merge-preview.js';
import { commitFolderPaths } from './repo-write.js';
import { latestEvent } from './needs-you.js';
import { git, loggedFields } from './source-git.js';
import { stepFiles } from './step-diff.js';

export interface CommitRange {
  from_sha: string;
  to_sha: string;
  include_merged?: true;
}

interface FolderChange {
  paths: string[];
  shared: { id: string; title: string }[];
  range?: CommitRange;
}

export function folderWork(ctx: ControlContext, sessionId: string, includeDiscarded = false) {
  const paths = new Map<string, Map<string, string>>();
  const ranges: CommitRange[] = [];
  const rows = ctx.store
    .statement(
      `SELECT payload FROM events WHERE aggregate_id=$id AND kind='session.folder_changes'
     AND sequence > coalesce((SELECT max(sequence) FROM events WHERE aggregate_id=$id
       AND (kind='session.merged' OR (kind='session.discarded' AND NOT $includeDiscarded))),0) ORDER BY sequence`,
    )
    .all({ id: sessionId, includeDiscarded: Number(includeDiscarded) }) as { payload: string }[];
  for (const row of rows) {
    const change = JSON.parse(row.payload) as FolderChange;
    for (const name of change.paths) {
      let peers = paths.get(name);
      if (!peers) paths.set(name, (peers = new Map()));
      for (const peer of change.shared) peers.set(peer.id, peer.title);
    }
    if (change.range) ranges.push(change.range);
  }
  return { paths, ranges };
}

export async function reachableFolderRanges(root: string, ranges: CommitRange[], head: string) {
  const kept: CommitRange[] = [];
  for (const range of ranges) {
    const tip = range.to_sha === head ? head : await mergeBase(root, range.to_sha, head);
    if (!tip) continue;
    if (tip !== range.to_sha) {
      // A legacy range can keep a prefix after a reset. Turn observations record one commit each.
      if (
        !range.include_merged ||
        tip === range.from_sha ||
        !(await git(root, ['rev-list', '-1', `${range.from_sha}..${tip}`])).trim()
      )
        continue;
    }
    const previous = kept.at(-1);
    if (previous?.to_sha === range.from_sha && previous.include_merged === range.include_merged)
      previous.to_sha = tip;
    else kept.push({ ...range, to_sha: tip });
  }
  return kept;
}

export function sharedFolderPaths(
  ctx: ControlContext,
  session: Session,
  paths: ReturnType<typeof folderWork>['paths'],
  dirtyPaths: string[],
  confirmed?: string[],
) {
  const root = ctx.store.must<Workspace>('workspaces', session.workspace_id!).source;
  for (const other of ctx.store.list<Session>('sessions')) {
    if (
      other.project_id !== session.project_id ||
      !other.workspace_id ||
      other.id === session.id ||
      other.outcome === 'merged'
    )
      continue;
    const workspace = ctx.store.must<Workspace>('workspaces', other.workspace_id);
    if (workspace.kind !== 'in_place' || workspace.source !== root) continue;
    const left = other.outcome || other.archived_at || other.state === 'closed';
    for (const name of folderWork(ctx, other.id, true).paths.keys())
      if (!left || dirtyPaths.includes(name)) paths.get(name)?.set(other.id, other.title ?? '');
  }
  const deleted = ctx.store
    .statement(
      `SELECT d.aggregate_id AS id, d.payload->>'$.title' AS title FROM events d
     JOIN events o ON o.aggregate_id=d.aggregate_id AND o.kind='session.opened'
     JOIN workspaces w ON w.id=o.payload->>'$.workspace_id'
     WHERE d.kind='session.deleted' AND d.project_id=? AND w.data->>'$.kind'='in_place'
       AND w.data->>'$.source'=?`,
    )
    .all(session.project_id, root!) as { id: string; title: string }[];
  for (const peer of deleted) {
    for (const peers of paths.values()) peers.delete(peer.id);
    for (const name of folderWork(ctx, peer.id, true).paths.keys())
      if (dirtyPaths.includes(name)) paths.get(name)?.set(peer.id, peer.title);
  }
  const conflicts = [...paths]
    .filter(([, peers]) => peers.size)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, peers]) => ({
      path,
      sessions: [...peers].map(([id, title]) => ({
        id,
        title: ctx.store.get<Session>('sessions', id)?.title ?? title,
      })),
    }));
  if (conflicts.some((file) => !confirmed?.includes(file.path)))
    return new DomainError(
      'shared_paths',
      `Shared paths: ${conflicts.map((file) => `${file.path} (${file.sessions.map((peer) => `${peer.id}: ${peer.title}`).join(', ')})`).join('; ')}. To land anyway, pass the confirmed paths in allow_shared_paths.`,
      { paths: conflicts },
    );
}

interface FolderSnapshot {
  root: string;
  sessions: string[];
  head: string;
  dirty: [string, string][];
}

function snapshot(ctx: ControlContext, workspace: Workspace): FolderSnapshot | undefined {
  const event = ctx.store
    .statement(
      `SELECT payload FROM events WHERE project_id=? AND kind='workspace.folder_turns'
      AND payload->>'$.root'=? ORDER BY sequence DESC LIMIT 1`,
    )
    .get(workspace.project_id, workspace.source!) as { payload: string } | undefined;
  return event && (JSON.parse(event.payload) as FolderSnapshot);
}

function recordChanges(ctx: ControlContext, ids: string[], paths: string[], range?: CommitRange) {
  const sessions = ids.map((id) => ctx.store.must<Session>('sessions', id));
  for (const session of sessions)
    ctx.store.event('session.folder_changes', session, session.project_id, {
      paths,
      range,
      shared: sessions
        .filter((s) => s.id !== session.id)
        .map((s) => ({ id: s.id, title: s.title ?? '' })),
    } satisfies FolderChange);
}

/** A boundary belongs to the turns that were running before it. Serialize boundaries for each checkout. */
const observing = new Map<string, Promise<void>>();

async function atFolderBoundary<T>(root: string, run: () => Promise<T>): Promise<T> {
  while (observing.has(root)) await observing.get(root);
  let release!: () => void;
  observing.set(
    root,
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  try {
    return await run();
  } finally {
    observing.delete(root);
    release();
  }
}

export async function observeFolder(
  ctx: ControlContext,
  session: Session,
  action: 'start' | 'end' | 'read',
) {
  if (!session.workspace_id) return;
  const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id);
  if (workspace.kind === 'in_place')
    await atFolderBoundary(workspace.source!, () => observe(ctx, workspace, session.id, action));
}

type FolderCommit = NonNullable<Awaited<ReturnType<typeof commitFolderPaths>>>;

async function observe(
  ctx: ControlContext,
  workspace: Workspace,
  sessionId: string,
  action: 'start' | 'end' | 'read',
  landed?: FolderCommit,
) {
  const root = workspace.source!;
  const before = snapshot(ctx, workspace);
  const active = new Set(before?.sessions);
  if (
    (action === 'start' && active.has(sessionId)) ||
    (action === 'end' && !active.has(sessionId)) ||
    (action === 'read' && !active.size)
  )
    return;
  if (!(await gitFolderAsync(root))) return;
  const [head, status] = await Promise.all([
    git(root, ['rev-parse', '--verify', 'HEAD']).then((text) => text.trim()),
    git(root, [
      ...(await globalExcludes()),
      'status',
      '--porcelain=v1',
      '--no-renames',
      '--untracked-files=all',
      '-z',
    ]),
  ]);
  const dirty = new Map(
    status
      .split('\0')
      .filter(Boolean)
      .map((entry) => {
        const name = entry.slice(3);
        const stat = lstatSync(path.join(root, name), { throwIfNoEntry: false });
        return [
          name,
          `${entry.slice(0, 2)}:${stat?.ino}:${stat?.size}:${stat?.ctimeMs}:${stat?.mtimeMs}`,
        ] as const;
      }),
  );
  const changed = new Set<string>();
  const commits: { owner: string; range: CommitRange }[] = [];
  if (before && active.size) {
    const previous = new Map(before.dirty);
    for (const name of new Set([...dirty.keys(), ...previous.keys()])) {
      const was = previous.get(name),
        now = dirty.get(name);
      if (was === now) continue;
      // Publishing a landing changes index status, but never writes the working file.
      if (landed?.paths.includes(name) && (!now || was?.slice(2) === now.slice(2))) continue;
      changed.add(name);
    }
    const from = landed?.range.to_sha ?? before.head;
    if (from !== head) {
      const history = loggedFields(
        await git(root, [
          'log',
          '--reverse',
          '--first-parent',
          '--diff-merges=first-parent',
          '--format=%x00%H%x00%P',
          '--name-only',
          '--no-renames',
          '-z',
          `${from}..${head}`,
          '--',
        ]),
        2,
      );
      // The filesystem identifies the overlapping turns; the Git process identifies the commit author.
      const missing = new Set(history.map(({ fields }) => fields[0]!));
      const owners = new Map<string, string>();
      const pageSize = 256;
      for (let skip = 0; missing.size; skip += pageSize) {
        const reflog = await git(root, [
          'reflog',
          'show',
          '-z',
          '--format=%H%x00%gs',
          '--grep-reflog=^pantheon-session ',
          '-n',
          String(pageSize),
          `--skip=${skip}`,
          'HEAD',
        ]);
        const entries = reflog.split('\0');
        for (let i = 0; i + 1 < entries.length; i += 2) {
          const owner = /^pantheon-session ([^: ]+):/.exec(entries[i + 1]!)?.[1];
          if (owner && missing.delete(entries[i]!)) owners.set(entries[i]!, owner);
        }
        if (entries.length <= 2 * pageSize) break;
      }
      for (const {
        fields: [sha, parents],
        names,
      } of history) {
        for (const name of names) changed.add(name);
        const owner = owners.get(sha!);
        if (owner && active.has(owner))
          commits.push({ owner, range: { from_sha: parents!.split(' ')[0]!, to_sha: sha! } });
      }
    }
  }
  ctx.store.transaction(() => {
    if (changed.size) recordChanges(ctx, [...active], [...changed]);
    for (const { owner, range } of commits) recordChanges(ctx, [owner], [], range);
    if (action === 'start') active.add(sessionId);
    if (action === 'end') active.delete(sessionId);
    if (action !== 'read' || changed.size || before?.head !== head)
      ctx.store.event('workspace.folder_turns', workspace, workspace.project_id, {
        root,
        sessions: [...active],
        head,
        dirty: active.size ? [...dirty] : [],
      } satisfies FolderSnapshot);
  });
}

export function commitFolderWork(
  ctx: ControlContext,
  workspace: Workspace,
  session: Session,
  paths: string[],
  check: () => void,
) {
  return atFolderBoundary(workspace.source!, async () => {
    const committed = await commitFolderPaths(
      workspace.path,
      paths,
      session.title || 'Pantheon session',
      async () => {
        await observe(ctx, workspace, session.id, 'read');
        check();
      },
    );
    if (committed) {
      recordChanges(ctx, [session.id], committed.paths, committed.range);
      await observe(ctx, workspace, session.id, 'read', committed);
    }
    return committed;
  });
}

/** The completion owns the successful edit; an interrupted or refused tool start claims nothing. */
export function recordFolderEdit(
  ctx: ControlContext,
  session: Session,
  event: Extract<AgentEvent, { kind: 'tool.completed' }>,
) {
  if (!event.ok || !session.workspace_id) return;
  const workspace = ctx.store.must<Workspace>('workspaces', session.workspace_id);
  if (workspace.kind !== 'in_place') return;
  const row = ctx.store
    .statement(
      `SELECT payload FROM events WHERE aggregate_id=? AND kind='agent.tool.started'
     AND payload->>'$.tool_call_id'=? AND payload->>'$.turn_id' IS ? ORDER BY sequence DESC LIMIT 1`,
    )
    .get(session.id, event.tool_call_id, event.turn_id ?? null) as { payload: string } | undefined;
  if (!row) return;
  const call = JSON.parse(row.payload) as Extract<AgentEvent, { kind: 'tool.started' }>;
  const moved: string[] = [];
  const files = stepFiles(call.name, call.input, (name) => moved.push(name));
  const paths = [...moved, ...files.map((file) => file.path)]
    .map((name) => path.relative(workspace.source!, path.resolve(workspace.path, name)))
    .filter((name) => name && name !== '..' && !name.startsWith('../') && !path.isAbsolute(name));
  if (paths.length)
    recordChanges(
      ctx,
      [...new Set([session.id, ...(snapshot(ctx, workspace)?.sessions ?? [])])],
      paths,
    );
}

export async function folderDirtyPaths(root: string, untracked: string[]) {
  const tracked = await git(root, ['diff', '--name-only', '--no-renames', '-z', 'HEAD', '--']);
  return [...new Set([...tracked.split('\0').filter(Boolean), ...untracked])];
}

export async function recoverFolderTurns(ctx: ControlContext) {
  for (const workspace of ctx.store.list<Workspace>('workspaces')) {
    if (workspace.kind !== 'in_place') continue;
    const before = snapshot(ctx, workspace);
    if (!before && !latestEvent(ctx, workspace.id, 'workspace.folder_history_read')) {
      for (const session of ctx.store.list<Session>('sessions')) {
        if (
          session.workspace_id !== workspace.id ||
          session.outcome ||
          session.state === 'closed' ||
          latestEvent(ctx, session.id, 'session.folder_changes')
        )
          continue;
        const root = workspace.source!;
        const base = session.in_place?.base_sha;
        let legacy: FolderChange | undefined;
        if (!session.archived_at && base && (await gitFolderAsync(root))) {
          const head = (await git(root, ['rev-parse', 'HEAD'])).trim();
          const untracked = await git(root, [
            ...(await globalExcludes()),
            'ls-files',
            '--others',
            '--exclude-standard',
            '-z',
          ]);
          const paths = await folderDirtyPaths(root, untracked.split('\0').filter(Boolean));
          legacy = { paths, shared: [] };
          if (head !== base) {
            // Before folder sharing, the open writer owned the entire base..HEAD range.
            const names = await git(root, [
              'diff',
              '--no-renames',
              '--name-only',
              '-z',
              base,
              head,
            ]);
            legacy.paths = [...new Set([...paths, ...names.split('\0').filter(Boolean)])];
            legacy.range = { from_sha: base, to_sha: head, include_merged: true };
          }
        }
        ctx.store.transaction(() => {
          if (legacy && (legacy.paths.length || legacy.range))
            ctx.store.event('session.folder_changes', session, session.project_id, legacy);
          const cutoff = latestEvent(ctx, session.id, 'session.merged')?.sequence ?? 0;
          const calls = ctx.store
            .statement(
              "SELECT payload FROM events WHERE aggregate_id=? AND kind='agent.tool.completed' AND sequence>? ORDER BY sequence",
            )
            .all(session.id, cutoff) as { payload: string }[];
          for (const call of calls) recordFolderEdit(ctx, session, JSON.parse(call.payload));
        });
      }
      ctx.store.event('workspace.folder_history_read', workspace, workspace.project_id, {});
    }
    for (const id of before?.sessions ?? [])
      await observeFolder(ctx, ctx.store.must<Session>('sessions', id), 'end');
  }
}
