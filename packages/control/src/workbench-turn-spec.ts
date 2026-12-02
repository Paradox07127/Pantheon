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
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  credentialRole,
  DomainError,
  id,
  requireThat,
  NATIVE_ENV_ALLOWLIST,
  type Principal,
  type Project,
  type Session,
  type SessionSpec,
  type SessionTurn,
  type TurnAttachment,
  type Workspace,
} from '@pantheon/domain';
import type { AttachmentMeta } from '@pantheon/protocol';
import {
  inside,
  projectAccess,
  sessionMcp,
  sessionAdapter,
  usesPantheonTools,
  type ControlContext,
} from './context.js';
import { buildHandoff } from './handoff.js';
import { inheritedEnvAllowlist, managedSessionSpec, sessionExtensions } from './native-session.js';
import { worktreeSandbox } from './protection.js';
import { writerTempDirectory } from './workspace-removal.js';
import { residentInstructionBlock } from './resident.js';
import { conductorInstructions } from './conductor.js';
import { attachmentsDirectory } from './workbench-session-common.js';

// One turn runs at most six hours; adapters time it with setTimeout, which fires at once above 2^31 - 1 ms.
const WORKBENCH_TURN_MS = 6 * 60 * 60 * 1000;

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
export function referencedSession(
  ctx: ControlContext,
  projectId: string,
  sessionId: string,
): Session {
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
