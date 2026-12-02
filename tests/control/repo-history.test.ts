import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { Project, Session } from '@pantheon/domain';
import { user } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

function commitFile(root: string, name: string, text: string) {
  writeFileSync(path.join(root, name), text);
  git(root, 'add', '--', name);
  git(root, 'commit', '-qm', `Update ${name}`);
  return git(root, 'rev-parse', 'HEAD');
}

it('pages the commit log in order from the requested ref', async () => {
  const f = await workbenchFixture();
  const first = git(f.source, 'rev-parse', 'HEAD');
  const second = commitFile(f.source, 'answer.txt', 'second\n');
  git(f.source, 'tag', 'release');
  commitFile(f.source, 'answer.txt', 'third\n');
  const page = (skip: number) =>
    f.control.repoLog(user, { project_id: f.project.id, ref: 'release', limit: 1, skip });
  expect(await page(0)).toMatchObject({
    commits: [
      { sha: second, parents: [first], refs: ['tag: release'], subject: 'Update answer.txt' },
    ],
    has_more: true,
  });
  expect(await page(1)).toMatchObject({ commits: [{ sha: first, parents: [] }], has_more: false });
  expect(await page(2)).toEqual({ commits: [], has_more: false });
});

it('diffs root and ordinary commits and compares diverging refs from their merge base', async () => {
  const f = await workbenchFixture();
  const base = git(f.source, 'rev-parse', 'HEAD');
  git(f.source, 'switch', '-qc', 'feature');
  const head = commitFile(f.source, 'feature.txt', 'branch change\n');
  git(f.source, 'switch', '-q', 'main');
  commitFile(f.source, 'main.txt', 'main change\n');
  expect(await f.control.repoCommitDiff(user, f.project.id, base)).toMatchObject({
    files: [{ path: 'answer.txt', status: 'added' }],
    hunks: [{ file: 'answer.txt', text: '+base' }],
  });
  const change = {
    from_sha: base,
    to_sha: head,
    files: [{ path: 'feature.txt', status: 'added' }],
    hunks: [{ file: 'feature.txt', text: '+branch change' }],
  };
  expect(await f.control.repoCommitDiff(user, f.project.id, head)).toMatchObject(change);
  expect(await f.control.repoCompare(user, f.project.id, 'main', 'feature')).toMatchObject({
    ...change,
    merge_base: base,
    ahead: 1,
    behind: 1,
  });
});

it('blames each run of lines against the requested commit', async () => {
  const f = await workbenchFixture();
  const first = git(f.source, 'rev-parse', 'HEAD');
  const second = commitFile(f.source, 'answer.txt', 'base\nsecond\nthird\n');
  commitFile(f.source, 'answer.txt', 'later\n');
  const blame = await f.control.repoBlame(user, {
    project_id: f.project.id,
    path: 'answer.txt',
    ref: second,
  });
  expect(blame).toMatchObject({
    sha: second,
    text: 'base\nsecond\nthird\n',
    truncated: false,
    chunks: [
      { start: 1, count: 1, sha: first, author: 'Workbench Fixture' },
      { start: 2, count: 2, sha: second, author: 'Workbench Fixture' },
    ],
  });
});

it('follows file history through a rename', async () => {
  const f = await workbenchFixture();
  const original = git(f.source, 'rev-parse', 'HEAD');
  writeFileSync(path.join(f.source, 'notes.txt'), 'related change\n');
  git(f.source, 'add', 'notes.txt');
  const beforeRename = commitFile(f.source, 'answer.txt', 'updated answer\n');
  git(f.source, 'mv', 'answer.txt', 'answer[1].txt');
  git(f.source, 'commit', '-qm', 'Rename answer');
  const rename = git(f.source, 'rev-parse', 'HEAD');
  const edit = commitFile(f.source, 'answer[1].txt', 'new answer\n');
  commitFile(f.source, 'answer1.txt', 'different file\n');
  const history = await f.control.repoFileHistory(user, {
    project_id: f.project.id,
    path: 'answer[1].txt',
  });
  expect(history.changes.map(({ sha }) => sha)).toEqual([edit, rename, beforeRename, original]);
  expect(history.cochange).toEqual([{ path: 'notes.txt', together: 1 }]);
});

it('refuses repository history to a principal of another project', async () => {
  const f = await workbenchFixture();
  const project = f.store.insert<Project>('projects', { ...f.project, id: 'other-project' });
  const session = f.store.insert<Session>('sessions', {
    id: 'other-session',
    revision: 1,
    project_id: project.id,
    runtime: f.adapter.name,
    state: 'open',
    turn_count: 0,
    project_setup: true,
  });
  const principal = {
    id: `session:${session.id}`,
    role: 'planner' as const,
    project_id: project.id,
    session_id: session.id,
    expires_at: f.store.now() + 60000,
  };
  const project_id = f.project.id;
  const file = { project_id, path: 'answer.txt' };
  for (const read of [
    () => f.control.repoLog(principal, { project_id, skip: 0, limit: 1 }),
    () => f.control.repoCommitDiff(principal, project_id, 'HEAD'),
    () => f.control.repoCompare(principal, project_id, 'HEAD', 'HEAD'),
    () => f.control.repoCommitAfter(principal, { project_id, sha: 'HEAD' }),
    () => f.control.repoBlame(principal, file),
    () => f.control.repoFileHistory(principal, file),
  ]) {
    await expect(read()).rejects.toMatchObject({
      code: 'permission_denied',
      message: 'Project principal required',
    });
  }
});
