import type { ReviewMetrics } from '@pantheon/domain';
import type { ProjectGateRun } from '@pantheon/protocol';
import { compareRuntimes } from '../../components/RuntimeGlyph';
import { GATE_RUNS, gateState } from '../../lib/gate-model';

const failing = (r: ProjectGateRun['results'][number]) => {
  const state = gateState(r);
  return state === 'failed' || state === 'timed_out';
};

interface FlakyStep {
  key: string;
  name: string;
  commits: number;
}

export function gateQuality(runs: readonly ProjectGateRun[]): {
  firstPass: { passed: number; total: number };
  flaky: FlakyStep[];
} {
  const owners = runs.filter((run) => run.first);
  const seen = new Map<string, { name: string; by: Map<string, Set<'passed' | 'failed'>> }>();
  for (const run of runs.slice(0, GATE_RUNS)) {
    if (!run.commit) continue;
    for (const r of run.results) {
      if (gateState(r) === 'skipped') continue;
      const key = `${r.name}\0${r.command.join(' ')}`;
      const step = seen.get(key) ?? { name: r.name, by: new Map() };
      seen.set(key, step);
      const outcomes = step.by.get(run.commit) ?? new Set();
      step.by.set(run.commit, outcomes.add(failing(r) ? 'failed' : 'passed'));
    }
  }
  const flaky = [...seen]
    .map(([key, step]) => ({
      key,
      name: step.name,
      commits: [...step.by.values()].filter((outcomes) => outcomes.size === 2).length,
    }))
    .filter((step) => step.commits > 0)
    .sort((a, b) => b.commits - a.commits || a.name.localeCompare(b.name));
  return {
    firstPass: {
      passed: owners.filter((run) => !run.results.some(failing)).length,
      total: owners.length,
    },
    flaky,
  };
}

export type MatrixKey = 'unresolved' | 'adopted' | 'dismissed' | 'invalid';

const MATRIX_COUNT: Record<MatrixKey, (r: ReviewMetrics) => number> = {
  unresolved: (r) => r.unresolved,
  adopted: (r) => r.fixed,
  dismissed: (r) => r.intentional + r.not_worth_it + r.wrong,
  invalid: (r) => r.invalid,
};

const MATRIX_COLUMNS: readonly { key: MatrixKey; color: string }[] = [
  { key: 'unresolved', color: 'var(--wait)' },
  { key: 'adopted', color: 'var(--ok)' },
  { key: 'dismissed', color: 'var(--idle)' },
  { key: 'invalid', color: 'var(--bad)' },
];

interface MatrixRow {
  runtime: string;
  findings: number;
  adoption: number | null;
  cells: { key: MatrixKey; color: string; count: number; share: number }[];
}

export function reviewMatrix(rows: readonly ReviewMetrics[]): MatrixRow[] {
  return rows
    .slice()
    .sort((a, b) => compareRuntimes(a.runtime, b.runtime))
    .map((r) => ({
      runtime: r.runtime,
      findings: r.findings,
      adoption: r.findings ? r.fixed / r.findings : null,
      cells: MATRIX_COLUMNS.map((c) => {
        const count = MATRIX_COUNT[c.key](r);
        return { ...c, count, share: r.findings ? count / r.findings : 0 };
      }),
    }));
}
