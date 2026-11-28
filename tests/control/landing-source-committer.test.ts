import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { sourceCommitter } from '../../packages/control/src/landing.js';

const saved = { HOME: process.env.HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL };

afterEach(() => {
  for (const [key, value] of Object.entries(saved))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

it("reads the committer from the global config the user's environment names", async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'pantheon-committer-'));
  const source = path.join(folder, 'repo');
  execFileSync('git', ['init', '--quiet', source]);
  const config = path.join(folder, 'identity.gitconfig');
  writeFileSync(config, '[user]\n\tname = Ada Example\n\temail = ada@example.com\n');
  process.env.HOME = mkdtempSync(path.join(os.tmpdir(), 'pantheon-home-'));
  process.env.GIT_CONFIG_GLOBAL = config;
  expect(await sourceCommitter(source)).toEqual({ name: 'Ada Example', email: 'ada@example.com' });
});
