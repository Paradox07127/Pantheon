import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { user } from '../helpers.js';
import { git, workbenchFixture, idleSession } from './workbench-fixture.js';

/** Leaves one uncommitted edit, one untracked file and one committed new file in the worktree. */
function changeWorktree(work: string) {
  writeFileSync(path.join(work, 'answer.txt'), 'changed\nsecond\n');
  writeFileSync(path.join(work, 'notes.txt'), 'one\ntwo\nthree\n');
  writeFileSync(path.join(work, 'committed.txt'), 'kept\n');
  git(work, 'add', 'committed.txt');
  git(work, 'commit', '--quiet', '-m', 'Add a committed file');
}

it('lists committed, uncommitted and untracked changes against the session base commit', async () => {
  const f = await workbenchFixture();
  const sourceHead = git(f.source, 'rev-parse', 'HEAD');
  const { session, workspace } = await idleSession(f);
  changeWorktree(workspace.path);
  const diff = await f.control.sessionDiff(user, session.id);
  expect(diff).toMatchObject({
    session_id: session.id,
    base_sha: sourceHead,
    head_sha: git(workspace.path, 'rev-parse', 'HEAD'),
    truncated: false,
  });
  expect(workspace.base_sha).toBe(sourceHead);
  expect([...diff.files].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
    { path: 'answer.txt', additions: 2, deletions: 1, untracked: false },
    { path: 'committed.txt', additions: 1, deletions: 0, untracked: false },
    { path: 'notes.txt', additions: 3, deletions: 0, untracked: true },
  ]);
  expect(diff.patch).toContain('+changed');
  expect(diff.patch).toContain('+kept');
  expect(diff.patch).toContain('+three');
});
