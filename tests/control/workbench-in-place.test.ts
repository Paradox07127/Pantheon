import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { Session, Workspace } from '@pantheon/domain';
import type { ControlContext } from '../../packages/control/dist/context.js';
import { eventually } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

const contextOf = (f: Awaited<ReturnType<typeof workbenchFixture>>) =>
  (f.control as unknown as { ctx: ControlContext }).ctx;

const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return error as { code: string; message: string };
  }
  throw new Error('Expected a refusal');
};

const removals = (f: Awaited<ReturnType<typeof workbenchFixture>>) =>
  f.store.pending().filter((job) => job.kind === 'workspace.remove');

it('lists an adopted session as idle with its kind and the uncommitted changes of its folder, never as ready', async () => {
  const f = await workbenchFixture({ adoptable: true });
  const session = await f.adopt();
  // The list reuses a folder read for two seconds; an edit outside a turn shows after that.
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => void vi.useRealTimers());
  const listed = async () => {
    vi.setSystemTime(Date.now() + 2000);
    await f.prefetch();
    return f.list().find((each) => each.id === session.id)!;
  };
  expect(await listed()).toMatchObject({
    state: 'idle',
    workspace_kind: 'in_place',
    changes: { files: 0, additions: 0, deletions: 0 },
  });
  expect(await listed()).not.toHaveProperty('gate');

  writeFileSync(path.join(f.source, 'answer.txt'), 'base\nmore\n');
  writeFileSync(path.join(f.source, 'notes.txt'), 'one\ntwo\n');
  expect(await listed()).toMatchObject({
    state: 'idle',
    changes: { files: 2, additions: 3, deletions: 0 },
  });

  git(f.source, 'add', '.');
  git(f.source, 'commit', '--quiet', '-m', 'Terminal work');
  expect(await listed()).toMatchObject({
    state: 'idle',
    changes: { files: 0, additions: 0, deletions: 0 },
  });

  writeFileSync(path.join(f.source, '.git/HEAD'), 'ref: refs/heads/missing\n');
  expect(await listed()).toMatchObject({ state: 'idle', changes: null });
});

it('refuses to discard an adopted session and queues no removal of its folder', async () => {
  const f = await workbenchFixture({ adoptable: true });
  const session = await f.adopt();
  expect(
    refusal(() => f.call('session.discard', { session_id: session.id }, session.revision)),
  ).toMatchObject({ code: 'invalid_state' });
  expect(f.store.must<Session>('sessions', session.id)).toEqual(session);
  expect(removals(f)).toEqual([]);
});

it('deletes an adopted session without touching its folder or native record and returns its trace to the external lane', async () => {
  const f = await workbenchFixture({ adoptable: true });
  const nativeId = randomUUID();
  const session = await f.adopt({ native_id: nativeId });
  const trace = contextOf(f).trace!;
  await f.control.traceScan(5000);
  const lane = () =>
    trace.lanes(f.project.id).find((each) => each.lane.native_id === nativeId)?.lane;
  expect(lane()).toMatchObject({ source: 'pantheon', session_id: session.id });
  const folder = readdirSync(f.source, { recursive: true }).map(String).sort();
  const record = path.join(
    f.protectionPaths.home,
    '.claude/projects',
    f.source.replace(/[^a-zA-Z0-9]/g, '-'),
    `${nativeId}.jsonl`,
  );

  f.call('session.delete', { session_id: session.id }, session.revision);
  expect(f.store.get<Session>('sessions', session.id)).toBeUndefined();
  expect(f.store.get<Workspace>('workspaces', session.workspace_id!)).toBeDefined();
  expect(removals(f)).toEqual([]);
  await eventually(() => lane()?.source === 'external');
  expect(lane()).toMatchObject({ key: `native:claude:${nativeId}`, source: 'external' });
  expect(readdirSync(f.source, { recursive: true }).map(String).sort()).toEqual(folder);
  expect(existsSync(record)).toBe(true);
});
