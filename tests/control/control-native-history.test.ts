import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Session, SessionSpec } from '@pantheon/domain';
import type { ControlContext } from '../../packages/control/dist/context.js';
import { managedSessionSpec } from '../../packages/control/dist/native-session.js';
import { fixture } from '../helpers.js';
import { git } from './workbench-fixture.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
  vi.restoreAllMocks();
});

/** Worktree sessions branch from a commit of the project root. */
function commitProjectRoot(root: string) {
  git(root, 'init', '--quiet', '--initial-branch=main');
  writeFileSync(path.join(root, 'README.md'), 'fixture\n');
  git(root, 'add', '.');
  git(root, 'commit', '--quiet', '-m', 'Initial files');
}

async function setup(purpose?: 'project_setup') {
  const f = await fixture({ managedWorkspaces: true });
  cleanups.push(() => f.close());
  commitProjectRoot(f.projectRoot);
  // The first turn waits for the worktree, so the session is not launched yet.
  const session = await f.call<Session>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    input: '{"facts":{"opaque":true}}',
    ...(purpose ? { purpose } : {}),
  });
  const ctx = (f.control as unknown as { ctx: ControlContext }).ctx;
  const spec: SessionSpec = {
    platform_session_id: session.id,
    project_id: f.project.id,
    runtime: f.adapter.name,
    role: 'planner',
    device_id: 'local',
    cwd: f.projectRoot,
    env_allowlist: [],
    skills: [],
    mcp_servers: [],
    budget: { max_turns: 1, wall_time_ms: 10000 },
  };
  return { ...f, session, ctx, spec };
}

it('selects a protected managed store before launch and reuses it without changing the session revision', async () => {
  const f = await setup();
  f.spec.sandbox = { writable_roots: [], protected_entries: [] };
  const first = managedSessionSpec(f.ctx, f.spec);
  const selected = f.store.must<Session>('sessions', f.session.id);
  expect(selected.native_state_dir).toBe(
    path.join(f.root, 'state/native-sessions', f.project.id, f.adapter.name),
  );
  expect(first.native_state_dir).toBe(selected.native_state_dir);
  expect(first.native_title).toBe('fixture · Project conversation');
  expect(first.sandbox?.protected_entries).toContainEqual({
    path: path.join(f.root, 'state/native-sessions'),
    deny: 'read_write',
  });
  managedSessionSpec(f.ctx, f.spec);
  expect(f.store.must<Session>('sessions', f.session.id).revision).toBe(selected.revision);
  expect(f.store.events().filter((e) => e.kind === 'session.native_history_selected')).toHaveLength(
    1,
  );
});

it('never relocates a legacy native ID implicitly during resume', async () => {
  const f = await setup();
  f.store.update('sessions', { ...f.session, native_id: 'old-global-native' }, f.session.revision);
  const resumed = managedSessionSpec(f.ctx, f.spec);
  expect(resumed.native_state_dir).toBeUndefined();
  expect(f.store.must<Session>('sessions', f.session.id).native_id).toBe('old-global-native');
  expect(
    f.store.events().find((e) => e.kind === 'session.native_history_selected')?.payload,
  ).toMatchObject({ mode: 'legacy' });
});
