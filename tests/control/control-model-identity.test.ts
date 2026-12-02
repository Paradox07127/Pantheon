import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Session } from '@pantheon/domain';
import type { ControlContext } from '../../packages/control/dist/context.js';
import { awaitWorkspaceReady, eventually, fixture } from '../helpers.js';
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

async function setup() {
  const f = await fixture({ managedWorkspaces: true });
  cleanups.push(() => f.close());
  commitProjectRoot(f.projectRoot);
  vi.spyOn(f.adapter, 'send').mockImplementation(async (_handle, turn) => ({
    turn_id: turn.turn_id,
    status: 'delivered',
  }));
  const start = vi.spyOn(f.adapter, 'start');
  const resume = vi.spyOn(f.adapter, 'resume');
  const ctx = (f.control as unknown as { ctx: ControlContext }).ctx;
  return { ...f, startSpy: start, resumeSpy: resume, ctx };
}

async function open(f: Awaited<ReturnType<typeof setup>>) {
  const session = await f.call<Session>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    model: 'requested-model',
    input: 'Continue',
  });
  // The first turn waits for the worktree; no session command sets a profile version.
  return f.store.update('sessions', { ...session, profile_version: 3 }, session.revision);
}

it.each(['start', 'resume'] as const)(
  'persists session configuration and passes it on %s',
  async (method) => {
    const f = await setup();
    let session = await open(f);
    expect(session).toMatchObject({
      requested_model: 'requested-model',
      profile_version: 3,
      device_id: 'local',
    });
    expect(session).not.toHaveProperty('model');
    if (method === 'resume')
      session = f.store.update(
        'sessions',
        { ...session, native_id: 'previous-native', reported_model: 'old-report' },
        session.revision,
      );
    const calls = method === 'start' ? f.startSpy.mock.calls : f.resumeSpy.mock.calls;
    await awaitWorkspaceReady(f.control, session.workspace_id!);
    await eventually(
      () => calls.length > 0,
      () => f.control.tick(),
    );
    expect(calls[0]![0]).toMatchObject({
      model: 'requested-model',
      profile_version: 3,
      device_id: 'local',
    });
    if (method === 'resume') expect(calls[0]![1]).toBe('previous-native');
    const saved = f.store.must<Session>('sessions', session.id);
    expect(saved.requested_model).toBe('requested-model');
    expect(saved.reported_model).toBeUndefined();
  },
);
