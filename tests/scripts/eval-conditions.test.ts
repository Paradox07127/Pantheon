import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

type Condition = {
  name: string;
  mode: string;
};
type Job<T> = { task: T; condition: Condition; repetition: number };
// The tests project only typechecks the scripts it lists, so this module is imported by URL.
const {
  jobOrder,
  parseConditions,
}: {
  jobOrder<T>(tasks: T[], conditions: Condition[], repetitions: number): Job<T>[];
  parseConditions(names: string[]): Condition[];
} = await import(new URL('../eval/lib/conditions.mjs', import.meta.url).href);

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const evalRun = (...args: string[]) =>
  spawnSync(process.execPath, [path.join(repoRoot, 'scripts/eval.mjs'), 'run', ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
const outside = path.join(os.homedir(), '.pantheon-eval');

describe('the order of eval jobs', () => {
  it('alternates two conditions as A B, B A, B A, A B over tasks and repetitions', () => {
    const jobs = jobOrder(['one', 'two'], parseConditions(['plain', 'bare']), 2);
    expect(jobs.map((job) => [job.task, job.repetition, job.condition.name])).toEqual([
      ['one', 0, 'plain'],
      ['one', 0, 'bare'],
      ['two', 0, 'bare'],
      ['two', 0, 'plain'],
      ['one', 1, 'bare'],
      ['one', 1, 'plain'],
      ['two', 1, 'plain'],
      ['two', 1, 'bare'],
    ]);
  });
});

describe('eval run refusals', () => {
  it('refuses more than five real runs without --over-cap', () => {
    const result = evalRun('--runtime', 'codex', '--workspace', outside);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/24 real runs.*--over-cap/);
  });
});
