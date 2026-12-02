import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { runGit } from '../../packages/control/dist/git.js';

const roots: string[] = [];
const fresh = (prefix: string) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(root);
  return root;
};

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function plainGit(cwd: string, args: string[]) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    env: {
      PATH: process.env.PATH,
      TMPDIR: os.tmpdir(),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Environment Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Environment Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function repository(root: string) {
  mkdirSync(root, { recursive: true });
  plainGit(root, ['init', '--quiet', '--initial-branch=main']);
  writeFileSync(path.join(root, 'file.txt'), 'base\n');
  plainGit(root, ['add', '.']);
  plainGit(root, ['commit', '--quiet', '-m', 'Initial file']);
  return root;
}

it('neutralizes the filter for every parallel call in a repository whose config is not cached', async () => {
  const root = repository(fresh('pantheon-git-parallel-uncached-'));
  const marker = path.join(root, 'clean-ran');
  const script = path.join(root, 'clean.sh');
  writeFileSync(script, `#!/bin/sh\nprintf executed > '${marker}'\ncat\n`);
  chmodSync(script, 0o700);
  writeFileSync(path.join(root, '.gitattributes'), 'filtered.txt filter=fixture\n');
  writeFileSync(path.join(root, 'filtered.txt'), 'filtered\n');
  const drivers = path.join(root, 'drivers.cfg');
  writeFileSync(drivers, `[filter "fixture"]\n\tclean = ${script}\n`);
  // A condition on the branch is not tracked, so this config is never cached.
  plainGit(root, ['config', 'includeIf.onbranch:main.path', drivers]);
  const results = await Promise.all(
    Array.from({ length: 4 }, () =>
      runGit(root, ['hash-object', '--', 'filtered.txt'], undefined, true),
    ),
  );
  expect(results.map((result) => result.exit_code)).toEqual([0, 0, 0, 0]);
  expect(existsSync(marker)).toBe(false);
  // Plain git reaches the same driver, so it is live.
  plainGit(root, ['hash-object', '--', 'filtered.txt']);
  expect(existsSync(marker)).toBe(true);
});
