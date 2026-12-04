import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

it.each([
  {
    checks: [{ what: 'A checked behavior', ok: true }],
    exit: 0,
    cleanup: true,
    status: 0,
    row: 'pass',
  },
  {
    checks: [{ what: 'A checked behavior', ok: true }],
    exit: 1,
    cleanup: true,
    status: 1,
    row: 'error',
  },
  { checks: [], exit: 0, cleanup: true, status: 1, row: 'error' },
  {
    checks: [{ what: 'A checked behavior', ok: true }],
    exit: 0,
    cleanup: false,
    status: 1,
    row: 'pass',
  },
])('requires passing assertions, a successful exit and fixture cleanup (%j)', (input) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-acceptance-runner-'));
  try {
    const verify = path.join(root, 'tests/acceptance/verify');
    const out = path.join(root, 'out');
    mkdirSync(path.join(verify, 'drivers'), { recursive: true });
    mkdirSync(out);
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
        cwd: root,
        env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      });
    git('init', '--quiet');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '--allow-empty',
      '--no-verify',
      '-m',
      'Fixture',
    );
    copyFileSync(
      new URL('../acceptance/verify/run.mjs', import.meta.url),
      path.join(verify, 'run.mjs'),
    );
    writeFileSync(
      path.join(verify, 'drivers/fixture.mjs'),
      `
      console.log(JSON.stringify(${JSON.stringify({ id: 'fixture', checks: input.checks, errors: [] })}));
      process.exitCode = ${input.exit};
    `,
    );
    writeFileSync(
      path.join(verify, 'boot.mjs'),
      `
      process.on('SIGTERM', () => {
        if (${input.cleanup}) console.log('STOPPED app fixture');
        process.exit(${input.cleanup ? 0 : 1});
      });
      console.log('READY ' + ${JSON.stringify(out)});
      setInterval(() => {}, 1000);
    `,
    );
    const result = spawnSync(
      process.execPath,
      [path.join(verify, 'run.mjs'), '--boot', 'fixture'],
      {
        encoding: 'utf8',
        timeout: 8000,
      },
    );
    expect(result.status, result.stderr || result.stdout).toBe(input.status);
    expect(JSON.parse(readFileSync(path.join(out, 'results.json'), 'utf8'))).toMatchObject([
      { id: 'fixture', result: input.row },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
