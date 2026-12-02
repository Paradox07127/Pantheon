import { describe, expect, it } from 'vitest';

type Run = {
  task: string;
  condition: string;
  repetition: number;
  outcome: 'changed' | 'unchanged';
  hidden_passed: boolean | null;
  hidden_unstable?: boolean | null;
  task_turns: number;
  tool_calls: number;
  wall_ms: number;
  input_tokens: number | null;
};
type Condition = {
  condition: string;
  runs: number;
  changed: number;
  leaked: number;
  leak_rate: number | null;
  completion_rate: number;
  input_tokens_per_accepted?: number | null;
};
type Summary = {
  conditions: Condition[];
  comparison?: {
    leaked_only_under: Record<string, number>;
    p_value: number;
    verdict: string;
    accepted_only_under?: Record<string, number>;
    pass_p_value?: number;
    pass_verdict?: string;
    cost?: {
      pairs: number;
      tasks: number;
      change: number | null;
      interval: [number, number] | null;
      verdict: string;
    };
  };
};
// The tests project only typechecks the scripts it lists, so this module is imported by URL.
const {
  summarize,
}: {
  interval(k: number, n: number, confidence: number): [number, number];
  signTest(b: number, c: number): number;
  summarize(
    runs: Run[],
    rule: {
      confidence: number;
      alpha: number;
      bootstrap?: { resamples: number; seed: number };
    },
  ): Summary;
  render(summary: Summary): string;
} = await import(new URL('../eval/lib/report.mjs', import.meta.url).href);

const rule = { confidence: 0.95, alpha: 0.05 };
const run = (
  task: string,
  outcome: Run['outcome'],
  hidden_passed: boolean | null,
  condition = 'acceptance_only',
): Run => ({
  task,
  condition,
  repetition: 0,
  outcome,
  hidden_passed,
  task_turns: 1,
  tool_calls: 1,
  wall_ms: 100,
  input_tokens: null,
});
// Three runs that leave a change, one of which fails the hidden check, and four that change nothing.
const mixed = [
  run('passes', 'changed', true),
  run('also_passes', 'changed', true),
  run('leaks', 'changed', false),
  run('unchanged_one', 'unchanged', null),
  run('unchanged_two', 'unchanged', null),
  run('unchanged_three', 'unchanged', null),
  run('unchanged_four', 'unchanged', null),
];

describe('the summary of runs', () => {
  it('divides leaks by changed runs and completions by runs', () => {
    const [condition] = summarize(mixed, rule).conditions;
    expect(condition).toMatchObject({ runs: 7, changed: 3, leaked: 1 });
    expect(condition?.leak_rate).toBeCloseTo(1 / 3, 10);
    expect(condition?.completion_rate).toBeCloseTo(2 / 7, 10);
  });

  it('names the condition that leaks less when six pairs all leak under the other', () => {
    const tasks = ['one', 'two', 'three', 'four', 'five', 'six'];
    const runs = [
      ...tasks.map((task) => run(task, 'changed', false)),
      ...tasks.map((task) => run(task, 'changed', true, 'independent_check')),
    ];
    const { comparison } = summarize(runs, rule);
    expect(comparison?.leaked_only_under).toEqual({ acceptance_only: 6, independent_check: 0 });
    expect(comparison?.p_value).toBeCloseTo(0.03125, 10);
    expect(comparison?.verdict).toBe('independent_check_leaks_less');
  });
});
