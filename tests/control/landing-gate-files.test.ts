import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { gateFiles } from '../../packages/control/src/landing.js';
import { git } from './workbench-fixture.js';

function repositoryWith(files: string[]): string {
  const repository = mkdtempSync(path.join(os.tmpdir(), 'gate-files-'));
  onTestFinished(() => rmSync(repository, { recursive: true, force: true }));
  git(repository, 'init', '--quiet');
  for (const file of files) {
    mkdirSync(path.dirname(path.join(repository, file)), { recursive: true });
    writeFileSync(path.join(repository, file), 'contents\n');
  }
  git(repository, 'add', '-A');
  git(repository, 'commit', '--quiet', '-m', 'Files');
  return repository;
}

it('protects by default the repository files the gate argv and its shell scripts name', async () => {
  const repository = repositoryWith([
    'scripts/check.sh',
    'tools/run.mjs',
    'vitest.config.ts',
    'notes.txt',
    'tests/a.test.ts',
  ]);
  const commands = [
    { name: 'Script', argv: ['sh', '-c', "sh ./scripts/check.sh && node 'tools/run.mjs'; echo"] },
    { name: 'Tests', argv: ['vitest', 'run', '--config', 'vitest.config.ts', 'tests'] },
    { name: 'Missing', argv: ['node', 'missing.mjs', '/etc/hosts', '../outside.txt'] },
  ];
  expect((await gateFiles(repository, ['HEAD'], commands)).sort()).toEqual([
    'scripts/check.sh',
    'tools/run.mjs',
    'vitest.config.ts',
  ]);
});
