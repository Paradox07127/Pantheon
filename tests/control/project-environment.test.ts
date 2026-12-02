import { fixture, registerWorkspace } from '../helpers.js';
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { Project, Session, SessionSpec, Workspace } from '@pantheon/domain';
import { inputSchemas } from '@pantheon/protocol';
import type { ControlContext } from '../../packages/control/dist/context.js';
import { managedSessionSpec } from '../../packages/control/dist/native-session.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function setup() {
  const f = await fixture({ managedWorkspaces: true });
  cleanups.push(() => f.close());
  const extra = path.join(f.root, 'shared-library'),
    other = path.join(f.root, 'second-project'),
    repository = path.join(f.root, 'repository');
  mkdirSync(extra);
  mkdirSync(other);
  mkdirSync(repository);
  git(repository, 'init', '--quiet', '--initial-branch=main');
  const ctx = (f.control as unknown as { ctx: ControlContext }).ctx;
  const events = (kind: string) => f.store.events().filter((event) => event.kind === kind);
  return {
    ...f,
    ctx,
    projectRoot: realpathSync(f.projectRoot),
    extra: realpathSync(extra),
    other: realpathSync(other),
    repository: realpathSync(repository),
    events,
  };
}

/** A linked worktree of the project's folder, registered as session.create registers one. */
function worktree(f: Awaited<ReturnType<typeof setup>>) {
  return registerWorkspace(f.control, {
    project_id: f.project.id,
    kind: 'linked_worktree',
    source: f.projectRoot,
    base_ref: 'HEAD',
  });
}

/** A conversation without a worktree, stored as the dispatcher reads it. */
function conversation(f: Awaited<ReturnType<typeof setup>>, state: Session['state'] = 'open') {
  return f.store.insert<Session>('sessions', {
    id: `conversation-${state}`,
    revision: 1,
    project_id: f.project.id,
    runtime: f.adapter.name,
    device_id: 'local',
    state,
    turn_count: 0,
  });
}

it('opens a project with several roots and environment variables and keeps values out of events', async () => {
  const f = await setup();
  const project = await f.call<Project>('project.open', {
    name: 'With environment',
    roots: [f.other, f.extra],
    env: { PROJECT_MARKER: 'secret-value' },
  });
  expect(project).toMatchObject({
    roots: [f.other, f.extra],
    env: { PROJECT_MARKER: 'secret-value' },
  });
  expect(project).not.toHaveProperty('root');
  expect(f.store.must<Project>('projects', project.id)).toEqual(project);
  expect(f.project).toMatchObject({ roots: [f.projectRoot] });
  expect(f.project).not.toHaveProperty('env');
  expect(JSON.stringify(f.store.events())).not.toContain('secret-value');
  expect(
    inputSchemas['project.open'].safeParse({ name: 'n', roots: ['/r'], env: { '1BAD': 'x' } })
      .success,
  ).toBe(false);
  expect(inputSchemas['project.open'].safeParse({ name: 'n', roots: [] }).success).toBe(false);
  expect(inputSchemas['project.open'].safeParse({ name: 'n', root: '/r' }).success).toBe(false);
});

it('rejects roots that equal, contain or lie inside a root of another project and names it', async () => {
  const f = await setup();
  const named = expect.objectContaining({
    code: 'scope_violation',
    message: expect.stringContaining('"fixture"'),
  });
  expect(() =>
    f.call('project.open', { name: 'Superset', roots: [f.projectRoot, f.extra] }),
  ).toThrow(named);
  const inside = path.join(f.projectRoot, 'inside');
  mkdirSync(inside);
  expect(() => f.call('project.open', { name: 'Inside', roots: [inside] })).toThrow(named);
  const inner = path.join(f.extra, 'inner');
  mkdirSync(inner);
  await f.call('project.open', { name: 'Inner', roots: [inner] });
  expect(() => f.call('project.open', { name: 'Containing', roots: [f.extra] })).toThrow(
    expect.objectContaining({
      code: 'scope_violation',
      message: expect.stringContaining('"Inner"'),
    }),
  );
  f.call('project.remove', { project_id: f.project.id }, f.project.revision);
  expect(() => f.call('project.open', { name: 'Inside', roots: [inside] })).toThrow(
    expect.objectContaining({
      code: 'scope_violation',
      message: expect.stringContaining('overlap removed project "fixture"'),
    }),
  );
  const second = await f.call<Project>('project.open', { name: 'Second', roots: [f.other] });
  expect(() =>
    f.call(
      'project.environment.set',
      { project_id: second.id, name: 'Second', roots: [f.other, f.projectRoot], env: {} },
      second.revision,
    ),
  ).toThrow(named);
  expect(f.store.list<Project>('projects')).toHaveLength(3);
});

it('refuses to drop a folder that a session still holds unmerged work from', async () => {
  const f = await setup();
  const session = f.store.insert<Session>('sessions', {
    id: 'unmerged-work',
    revision: 1,
    project_id: f.project.id,
    runtime: f.adapter.name,
    device_id: 'local',
    state: 'open',
    turn_count: 1,
    workspace_id: worktree(f).id,
  });
  const drop = () =>
    f.call<Project>(
      'project.environment.set',
      { project_id: f.project.id, name: f.project.name, roots: [f.extra], env: {} },
      f.store.must<Project>('projects', f.project.id).revision,
    );
  expect(drop).toThrow(
    expect.objectContaining({ code: 'root_in_use', message: expect.stringContaining(session.id) }),
  );
  expect(f.store.must<Project>('projects', f.project.id).roots).toEqual([f.projectRoot]);
  f.store.update<Session>(
    'sessions',
    { ...session, state: 'closed', outcome: 'discarded' },
    session.revision,
  );
  expect((await drop()).roots).toEqual([f.extra]);
});

it('refuses to remove a project while one of its sessions is running', async () => {
  const f = await setup();
  conversation(f, 'running');
  expect(() => f.call('project.remove', { project_id: f.project.id }, f.project.revision)).toThrow(
    expect.objectContaining({ code: 'resource_busy' }),
  );
  expect(f.store.must<Project>('projects', f.project.id)).not.toHaveProperty('removed_at');
});

it('removes a project and restores the same project with its history when the folder is opened again', async () => {
  const f = await setup();
  const workspace = worktree(f);
  const removed = f.call<Project>(
    'project.remove',
    { project_id: f.project.id },
    f.project.revision,
  );
  expect(removed.removed_at).toEqual(expect.any(Number));
  expect(f.events('project.removed')).toMatchObject([{ aggregate_id: f.project.id }]);
  const restored = await f.call<Project>('project.open', { name: 'Again', roots: [f.projectRoot] });
  expect(restored.id).toBe(f.project.id);
  expect(restored).not.toHaveProperty('removed_at');
  expect(restored.name).toBe(f.project.name);
  expect(f.events('project.restored')).toMatchObject([{ aggregate_id: f.project.id }]);
  expect(f.store.must<Workspace>('workspaces', workspace.id).project_id).toBe(f.project.id);
});

it('keeps writers to their workspace and gives every session the project variables', async () => {
  const f = await setup();
  await f.call(
    'project.environment.set',
    {
      project_id: f.project.id,
      name: f.project.name,
      roots: [f.projectRoot, f.extra],
      env: { PROJECT_MARKER: 'from-project' },
    },
    f.project.revision,
  );
  const session = conversation(f),
    workspace = worktree(f);
  const base: SessionSpec = {
    platform_session_id: session.id,
    project_id: f.project.id,
    runtime: f.adapter.name,
    role: 'writer',
    device_id: 'local',
    cwd: workspace.path,
    env_allowlist: [],
    skills: [],
    mcp_servers: [],
    budget: { max_turns: 1, wall_time_ms: 10000 },
  };
  const writer = managedSessionSpec(f.ctx, {
    ...base,
    sandbox: { writable_roots: [workspace.path], protected_entries: [] },
  });
  expect(writer.sandbox?.writable_roots).toEqual([workspace.path]);
  expect(writer.env).toEqual({ PANTHEON_SESSION_ID: session.id, PROJECT_MARKER: 'from-project' });
  const planner = managedSessionSpec(f.ctx, {
    ...base,
    role: 'planner',
    sandbox: { writable_roots: [], protected_entries: [] },
  });
  expect(planner.sandbox?.writable_roots).toEqual([]);
  expect(planner.env).toEqual({ PANTHEON_SESSION_ID: session.id, PROJECT_MARKER: 'from-project' });
});

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args],
    {
      cwd,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Environment Fixture',
        GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
        GIT_COMMITTER_NAME: 'Environment Fixture',
        GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  ).trim();
}
