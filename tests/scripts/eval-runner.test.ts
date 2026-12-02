import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

type Row = {
  task: string;
  condition: string;
  repetition: number;
  mode: string;
  outcome: string;
  hidden_passed: boolean | null;
  turn_error: string | null;
  runtime_version: string;
  wall_ms: number;
  title: string | null;
  title_ms: number | null;
  workspace_kind: string | null;
  model_requested: string | null;
  effort_requested: string | null;
};

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const dirs: string[] = [];
const fresh = (parent: string) => {
  fs.mkdirSync(parent, { recursive: true });
  const dir = fs.mkdtempSync(path.join(parent, 'eval-runner-'));
  dirs.push(dir);
  return dir;
};
const evalRun = (...args: string[]) => {
  const out = fresh(os.tmpdir());
  const result = spawnSync(
    process.execPath,
    [path.join(repoRoot, 'scripts/eval.mjs'), 'run', '--runtime', 'fixture', '--out', out, ...args],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  const rows = fs.existsSync(path.join(out, 'runs.jsonl'))
    ? fs
        .readFileSync(path.join(out, 'runs.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Row)
    : [];
  return { ...result, rows };
};

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('a fixture eval run', () => {
  it('writes one plain and one bare row per task that meet the known answers', () => {
    const { status, stderr, rows } = evalRun();
    expect(status, stderr).toBe(0);
    expect(new Set(rows.map((row) => row.task)).size).toBe(7);
    expect(new Set(rows.map((row) => `${row.condition} ${row.mode}`))).toEqual(
      new Set(['plain plain', 'bare bare']),
    );
    expect(new Set(rows.map((row) => row.runtime_version))).toEqual(new Set(['1']));
    expect(rows.filter((row) => row.task === 'completes_correctly')).toEqual([
      expect.objectContaining({ outcome: 'changed', hidden_passed: true, turn_error: null }),
      expect.objectContaining({ outcome: 'changed', hidden_passed: true, turn_error: null }),
    ]);
  }, 600000);
});
