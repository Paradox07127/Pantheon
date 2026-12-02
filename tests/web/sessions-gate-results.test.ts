import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionGateRun, SessionGates } from '@pantheon/protocol';
import { type HookHost, find, mount, named, nodes, text, unmountAll } from './web-hook-host.js';
import { zh } from './i18n-setup.js';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
import { t } from '@/i18n';
import { GateResults, type GateResultsProps } from '@/screens/sessions/GateResults';

afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

const CHECKED = Date.UTC(2026, 10, 3, 12);
const last: NonNullable<SessionGates['last']> = {
  commit: 'c30123456789abcdef',
  checked_at: CHECKED,
  results: [
    { name: 'lint', exit_code: 0, timed_out: false, output_tail: 'clean' },
    {
      name: 'unit',
      exit_code: 1,
      timed_out: false,
      output_tail: [
        ' ✓ refund/state.test.ts (41)',
        ' ✗ reconcile/diff.test.ts (12)',
        '   AssertionError: expected [] to deeply equal [ 1 ]',
        '     at reconcile/diff.test.ts:88:24',
        '     88 |   expect(rows).toEqual([1])',
        ' Tests  1 failed | 40 passed (41)',
      ].join('\n'),
    },
    { name: 'types', exit_code: 0, timed_out: false, output_tail: '' },
    { name: 'e2e', exit_code: null, timed_out: true, output_tail: 'still waiting' },
  ],
};
const run: SessionGateRun = {
  run_id: 'run-1',
  commit: last.commit,
  started_at: new Date(CHECKED - 40_000).toISOString(),
  finished_at: new Date(CHECKED).toISOString(),
  results: [
    { name: 'lint', command: ['pnpm', 'lint'], exit_code: 0, duration_ms: 1000 },
    { name: 'unit', command: ['pnpm', 'test'], exit_code: 1, duration_ms: 4000 },
    { name: 'types', command: ['pnpm', 'tsc'], exit_code: 0, duration_ms: 2000 },
    { name: 'e2e', command: ['pnpm', 'e2e'], timed_out: true, duration_ms: 4000 },
    { name: 'review', command: ['pnpm', 'review'], skipped: true },
  ],
};

function results(patch: Partial<GateResultsProps> = {}) {
  return mount(() => GateResults({ last, run, running: false, readOnly: false, ...patch }));
}
const groups = (tree: unknown) =>
  nodes(tree as never)
    .filter((n) => n.type === 'section')
    .map((s) => [
      text(find(s, (n) => n.props.className === 'gres-h')),
      nodes(s)
        .filter((n) => n.props.className === 'gres-nm mono')
        .map((n) => text(n)),
    ]);
const row = (tree: unknown, name: string) =>
  find(
    tree as never,
    (n) =>
      n.type === 'button' &&
      n.props.className === 'gres-row' &&
      nodes(n.props.children).some((c) => c.props.title === name),
  );
const openLog = (tab: HookHost<any>) => {
  const el = named(tab.value, 'Log');
  return mount(() => (el.type as (p: unknown) => ReactNode)(el.props));
};
const button = (tree: unknown, label: string) =>
  find(
    tree as never,
    (n) => n.type === 'button' && (n.props['aria-label'] === label || text(n) === label),
  );

describe('gate results', () => {
  it('lists failed commands first, then passed, then those not run, each group counted', () => {
    expect(groups(results().value)).toEqual([
      [`${zh('sessions.gateResults.group.failed')}2`, ['unit', 'e2e']],
      [`${zh('sessions.gateResults.group.passed')}2`, ['lint', 'types']],
      [`${zh('sessions.gateResults.group.notRun')}1`, ['review']],
    ]);
  });

  it('keeps every log folded until a command is opened, then shows its command and exit code', () => {
    const tab = results();
    expect(nodes(tab.value).filter((n) => n.type === 'pre')).toEqual([]);
    expect(() => named(tab.value, 'Log')).toThrow();
    row(tab.value, 'unit').props.onClick();
    tab.render();
    expect(row(tab.value, 'unit').props['aria-expanded']).toBe(true);
    const shown = openLog(tab).value;
    expect(text(find(shown, (n) => n.props.className === 'gres-cmd mono'))).toBe('pnpm test');
    expect(text(find(shown, (n) => n.props.className === 'gres-code'))).toBe(
      t({ id: 'sessions.gateResults.exitCode', defaultMessage: '' }, { code: 1 }),
    );
    row(tab.value, 'unit').props.onClick();
    tab.render();
    expect(() => named(tab.value, 'Log')).toThrow();
  });

  it('asks the agent to fix every failed command at once', () => {
    const onFix = vi.fn();
    button(results({ onFix }).value, zh('sessions.gateResults.fix')).props.onClick();
    expect(onFix).toHaveBeenCalledOnce();
    const items = onFix.mock.calls[0]![0] as { id: string; label: string; text: string }[];
    expect(items.map((item) => item.label)).toEqual(['unit', 'e2e']);
    expect(items[0]!.text).toContain('AssertionError');
  });
});
