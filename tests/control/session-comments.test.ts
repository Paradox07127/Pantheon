import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  credentialRole,
  type Principal,
  type Session,
  type SessionComment,
  type Workspace,
} from '@pantheon/domain';
import { user } from '../helpers.js';
import { git, workbenchFixture, idleSession } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

function add(f: Fixture, sessionId: string, extra = {}) {
  return f.call<SessionComment>('session.comment.add', {
    session_id: sessionId,
    path: 'src/answer.ts',
    line: 12,
    side: 'new',
    text: 'Explain this change',
    ...extra,
  });
}

it('stores all comment fields and lists by path, line and creation time within one session', async () => {
  const f = await workbenchFixture();
  const { session } = await idleSession(f);
  const { session: other } = await idleSession(f);
  vi.spyOn(f.store, 'now').mockReturnValue(100);
  const laterPath = add(f, session.id, { path: 'src/z.ts', side: 'old' });
  const laterLine = add(f, session.id, { line: 20 });
  const earlier = add(f, session.id);
  vi.mocked(f.store.now).mockReturnValue(200);
  const later = add(f, session.id);
  add(f, other.id);
  expect(earlier).toEqual({
    id: expect.any(String),
    revision: 1,
    session_id: session.id,
    path: 'src/answer.ts',
    line: 12,
    side: 'new',
    text: 'Explain this change',
    created_at: 100,
    state: 'open',
  });
  expect(f.control.sessionComments(user, session.id)).toEqual([
    earlier,
    later,
    laterLine,
    laterPath,
  ]);
  for (const text of ['', 'x'.repeat(10_001)]) expect(() => add(f, session.id, { text })).toThrow();
  expect(f.control.sessionComments(user, session.id)).toHaveLength(4);
  expect((await f.control.sessionPreflight(user, other.id)).open_comments).toBe(1);
});

it('resolves open comments to sent and kept and omits the count once none remain open', async () => {
  const f = await workbenchFixture();
  const { session } = await idleSession(f);
  const workspace = f.store.must<Workspace>('workspaces', session.workspace_id!);
  writeFileSync(path.join(workspace.path, 'answer.txt'), 'changed\n');
  git(workspace.path, 'add', '.');
  git(workspace.path, 'commit', '--quiet', '-m', 'Change the answer');
  const before = await f.control.sessionPreflight(user, session.id);
  expect(before.can_merge).toBe(true);
  expect(before).not.toHaveProperty('open_comments');
  const sent = add(f, session.id);
  const kept = add(f, session.id);
  expect(await f.control.sessionPreflight(user, session.id)).toEqual({
    ...before,
    open_comments: 2,
  });
  f.call('session.comment.resolve', { comment_id: sent.id, state: 'sent' }, sent.revision);
  expect((await f.control.sessionPreflight(user, session.id)).open_comments).toBe(1);
  f.call('session.comment.resolve', { comment_id: kept.id, state: 'kept' }, kept.revision);
  expect(await f.control.sessionPreflight(user, session.id)).toEqual(before);
  expect(f.control.sessionComments(user, session.id).map((comment) => comment.state)).toEqual([
    'sent',
    'kept',
  ]);
  expect(f.turns(session.id)).toHaveLength(1);
});

it('refuses comment mutations by the session credential', async () => {
  const f = await workbenchFixture();
  const { session: idle } = await idleSession(f);
  // Only a session with Pantheon tools holds a credential; a conductor is one.
  const session = f.store.update<Session>('sessions', { ...idle, conductor: true }, idle.revision);
  const comment = add(f, session.id);
  const principal: Principal = {
    id: 'session-credential',
    role: credentialRole(session)!,
    session_id: session.id,
    project_id: f.project.id,
    expires_at: f.store.now() + 60_000,
  };
  expect(f.control.sessionPrincipal(principal).principal).toEqual(principal);
  for (const [type, input, revision] of [
    [
      'session.comment.add',
      { session_id: session.id, path: 'file.ts', line: 1, side: 'old', text: 'Change it' },
      null,
    ],
    ['session.comment.resolve', { comment_id: comment.id, state: 'sent' }, comment.revision],
    ['session.comment.delete', { comment_id: comment.id }, comment.revision],
  ] as const)
    expect(() => f.call(type, input, revision, principal)).toThrow(
      expect.objectContaining({ code: 'permission_denied' }),
    );
  expect(f.control.sessionComments(user, session.id)).toEqual([comment]);
});
