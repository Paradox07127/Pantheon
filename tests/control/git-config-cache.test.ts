import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { runGit } from '@pantheon/control';

const roots: string[] = [];
// Moved past the interval within which the cache does not check the repository config again.
let elapsed = 0;
const clock = performance.now.bind(performance);
vi.spyOn(performance, 'now').mockImplementation(() => clock() + elapsed);
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function plainGit(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    env: {
      PATH: process.env.PATH,
      TMPDIR: os.tmpdir(),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Cache Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Cache Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

// A repository whose attributes select the fixture filter, which no config defines yet.
function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-config-cache-'));
  roots.push(root);
  const repo = path.join(root, 'repo');
  const tools = path.join(root, 'tools');
  mkdirSync(repo);
  mkdirSync(tools);
  plainGit(repo, ['init', '--quiet', '--initial-branch=main']);
  writeFileSync(path.join(repo, '.gitattributes'), 'filtered.txt filter=fixture\n');
  writeFileSync(path.join(repo, 'filtered.txt'), 'base\n');
  plainGit(repo, ['add', '.']);
  plainGit(repo, ['commit', '--quiet', '-m', 'Initial files']);
  const marker = path.join(tools, 'clean-ran');
  const script = path.join(tools, 'clean.sh');
  writeFileSync(script, `#!/bin/sh\nprintf executed > '${marker}'\ncat\n`);
  chmodSync(script, 0o700);
  const drivers = path.join(tools, 'drivers.cfg');
  writeFileSync(drivers, `[filter "fixture"]\n\tclean = ${script}\n`);
  return { root, repo, marker, script, drivers };
}

// Repeated calls give a cache every chance to fill before the configuration changes.
async function warm(cwd: string) {
  for (let index = 0; index < 3; index++)
    expect((await runGit(cwd, ['status', '--porcelain'], undefined, true)).exit_code).toBe(0);
}

async function expectNeutralized(cwd: string, marker: string, env?: NodeJS.ProcessEnv) {
  elapsed += 1000;
  writeFileSync(path.join(cwd, 'filtered.txt'), 'hardened\n');
  const result = await runGit(cwd, ['add', '--', 'filtered.txt'], undefined, true, { env });
  expect(result.exit_code).toBe(0);
  expect(existsSync(marker)).toBe(false);
  // Plain git reaches the same driver, so the change did make it live.
  writeFileSync(path.join(cwd, 'filtered.txt'), 'plain\n');
  plainGit(cwd, ['add', '--', 'filtered.txt'], env);
  expect(existsSync(marker)).toBe(true);
}

it('neutralizes a filter that runGit itself wrote to the repository config', async () => {
  const { repo, marker, script } = setup();
  await warm(repo);
  expect(
    (await runGit(repo, ['config', 'filter.fixture.clean', script], undefined, true)).exit_code,
  ).toBe(0);
  await expectNeutralized(repo, marker);
});

it('neutralizes a filter appended to the repository config file directly', async () => {
  const { repo, marker, script } = setup();
  await warm(repo);
  appendFileSync(path.join(repo, '.git', 'config'), `[filter "fixture"]\n\tclean = ${script}\n`);
  await expectNeutralized(repo, marker);
});

it.each([
  { state: 'missing', description: 'did not exist at the first call' },
  { state: 'existing', description: 'existed at the first call' },
  { state: 'nested', description: 'another included file names and did not exist at first' },
])('neutralizes a filter that appears in an included file that $description', async ({ state }) => {
  const { repo, marker, script } = setup();
  plainGit(repo, ['config', 'include.path', 'included.cfg']);
  let included = path.join(repo, '.git', 'included.cfg');
  if (state === 'existing') writeFileSync(included, '[core]\n\tquotepath = false\n');
  if (state === 'nested') {
    writeFileSync(included, '[include]\n\tpath = nested.cfg\n');
    included = path.join(repo, '.git', 'nested.cfg');
  }
  await warm(repo);
  writeFileSync(included, `[filter "fixture"]\n\tclean = ${script}\n`);
  await expectNeutralized(repo, marker);
});

it('neutralizes a filter from a global config selected through GIT_CONFIG_GLOBAL', async () => {
  const { repo, marker, drivers } = setup();
  await warm(repo);
  await expectNeutralized(repo, marker, { GIT_CONFIG_GLOBAL: drivers });
});
