import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { expect, it } from 'vitest';

const cli = (...args: string[]) =>
  spawnSync('node', [path.resolve('apps/cli/dist/index.js'), ...args], { encoding: 'utf8' });

it.each(['--help', '-h'])('prints usage and exits 0 for %s', (flag) => {
  const result = cli(flag);
  expect(result.status).toBe(0);
  expect(result.stdout).toMatch(/^Usage: pantheon /);
  expect(result.stdout).toContain('pantheon review [--base REF] [RANGE] [--runtime NAME]...');
  expect(result.stdout).toContain('pantheon review --delivery ID');
  expect(result.stdout).toContain('pantheon land [BRANCH | --delivery ID] [--message TEXT]');
  expect(result.stdout).toContain('[--allow-gate-change] [--cancel]');
  expect(result.stderr).toBe('');
});
