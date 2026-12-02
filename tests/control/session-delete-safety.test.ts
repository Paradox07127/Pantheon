import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Session, Workspace } from '@pantheon/domain';
import { eventually, user } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

const current = (f: Fixture, sessionId: string) => f.store.must<Session>('sessions', sessionId);
const remove = (f: Fixture, sessionId: string) =>
  f.call<Session>('session.delete', { session_id: sessionId }, current(f, sessionId).revision);
const end = (f: Fixture, sessionId: string, fields: Partial<Session>) => {
  const session = current(f, sessionId);
  return f.store.update<Session>(
    'sessions',
    { ...session, state: 'closed', ...fields },
    session.revision,
  );
};
const refuseCommit = (f: Fixture) =>
  vi.spyOn(f.control, 'failpoint').mockImplementation((name) => {
    if (name === 'before_transaction_commit') throw new Error('commit refused');
  });

/** Provisions the sessions' worktrees with one tick, so their first turns wait for the next tick. */
async function provisioned(f: Fixture, ...sessions: Session[]) {
  await f.control.tick();
  await eventually(() =>
    sessions.every(
      (session) =>
        f.store.must<Workspace>('workspaces', session.workspace_id!).provisioning?.state ===
        'ready',
    ),
  );
}

/** Holds the next adapter.start until the returned release is called. */
function holdStart(f: Fixture) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  f.start.mockImplementationOnce(async (spec, sink) => {
    await gate;
    return f.adapter.start(spec, sink);
  });
  return release;
}

it('refuses to delete a session whose native process is still starting', async () => {
  const f = await workbenchFixture();
  const release = holdStart(f);
  const session = await f.create();
  await provisioned(f, session);
  const ticking = f.control.tick();
  await eventually(() => f.start.mock.calls.length > 0);

  expect(() => remove(f, session.id)).toThrow(expect.objectContaining({ code: 'resource_busy' }));
  release();
  await ticking;
  expect(current(f, session.id).outcome).toBeUndefined();
});

it('keeps the files and the session of a delete whose command rolled back', async () => {
  const f = await workbenchFixture();
  const upload = f.control.addAttachment(
    user,
    f.project.id,
    'notes.txt',
    'text/plain',
    new TextEncoder().encode('notes'),
  );
  const session = await f.call<Session>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    input: 'Read the notes',
    attachments: [upload.id],
  });
  const history = path.join(f.root, 'state/native-sessions/own'),
    uploaded = path.join(f.root, 'state/attachments', f.project.id, upload.id);
  mkdirSync(history, { recursive: true });
  writeFileSync(path.join(history, 'history.jsonl'), '{}\n');
  end(f, session.id, { outcome: 'discarded', native_state_dir: history });

  const refused = refuseCommit(f);
  expect(() => remove(f, session.id)).toThrow('commit refused');
  refused.mockRestore();
  await new Promise((resolve) => setImmediate(resolve));
  expect(f.store.get<Session>('sessions', session.id)).toBeDefined();
  expect(existsSync(history)).toBe(true);
  expect(existsSync(uploaded)).toBe(true);

  remove(f, session.id);
  await new Promise((resolve) => setImmediate(resolve));
  expect(f.store.get<Session>('sessions', session.id)).toBeUndefined();
  expect(existsSync(history)).toBe(false);
  expect(existsSync(uploaded)).toBe(false);
});

it('keeps native history another session reaches through an alias or a descendant', async () => {
  const f = await workbenchFixture();
  const root = path.join(f.root, 'state/native-sessions'),
    shared = path.join(root, 'shared'),
    parent = path.join(root, 'parent'),
    child = path.join(parent, 'child');
  for (const directory of [shared, child]) {
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, 'history.jsonl'), '{}\n');
  }
  symlinkSync(shared, path.join(root, 'alias'));
  const first = await f.create('First'),
    second = await f.create('Second'),
    third = await f.create('Third'),
    fourth = await f.create('Fourth');
  end(f, first.id, { outcome: 'discarded', native_state_dir: shared });
  end(f, second.id, { outcome: 'discarded', native_state_dir: path.join(root, 'alias') });
  end(f, third.id, { outcome: 'discarded', native_state_dir: parent });
  end(f, fourth.id, { outcome: 'discarded', native_state_dir: child });

  remove(f, first.id);
  expect(existsSync(path.join(shared, 'history.jsonl'))).toBe(true);
  remove(f, third.id);
  expect(existsSync(path.join(child, 'history.jsonl'))).toBe(true);
});
