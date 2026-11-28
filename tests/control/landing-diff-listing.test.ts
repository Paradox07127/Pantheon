import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { rangeDiffWithSyncBounds } from '../../packages/control/src/landing-diff.js';
import { git, workbenchFixture } from './workbench-fixture.js';
import { user } from '../helpers.js';

it('counts the lines of a file listed after one whose name starts with a tab', async () => {
  const f = await workbenchFixture();
  const root = f.project.roots[0]!;
  writeFileSync(path.join(root, '\tlead'), 'one\n');
  writeFileSync(path.join(root, 'later.txt'), 'one\n');
  git(root, 'add', '-A');
  git(root, 'commit', '--quiet', '-m', 'Add files');
  const from = git(root, 'rev-parse', 'HEAD');
  writeFileSync(path.join(root, '\tlead'), 'two\nthree\nfour\n');
  writeFileSync(path.join(root, 'later.txt'), 'one\ntwo\n');
  git(root, 'commit', '--quiet', '-am', 'Change files');
  const diff = await rangeDiffWithSyncBounds(f.control['ctx'], user, f.project.id, {
    source: root,
    from_sha: from,
    to_sha: git(root, 'rev-parse', 'HEAD'),
  });
  expect(diff.files).toEqual([
    { path: '\tlead', status: 'modified', additions: 3, deletions: 1 },
    { path: 'later.txt', status: 'modified', additions: 1, deletions: 0 },
  ]);
});
