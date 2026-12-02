import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import type { RuntimeFinding, RuntimeReviewHistory } from '@pantheon/domain';
import { HookHost, find, named, text, mount, unmountAll } from './web-hook-host.js';
import { zh, zhf } from './i18n-setup.js';
const mock = vi.hoisted(() => ({ shell: {} as any, toast: (() => '') as any }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign(() => undefined, { getState: () => ({ refresh() {} }) }),
}));
vi.mock('@/store', () => ({
  useShell: Object.assign((selector: any) => selector(mock.shell), {
    getState: () => mock.shell,
  }),
}));
vi.mock('@/components/Toast', () => ({ toast: (options: unknown) => mock.toast(options) }));
import { useMemoryView } from '@/data/memory-view';
import { t } from '@/i18n';
import { ReviewRecords } from '@/screens/trace/ReviewRecords';

const phase = (value: string) =>
  t({ id: 'trace.reviews.phase', defaultMessage: '' }, { phase: value });

const at = (hours: number, minutes: number) => new Date(2026, 10, 13, hours, minutes).getTime();

const finding = (id: string, patch: Partial<RuntimeFinding> = {}): RuntimeFinding => ({
  id,
  kind: 'approval',
  layer: 'human',
  source: 'daemon',
  at: at(9, 30),
  lane_key: `lane-${id}`,
  duration_ms: 360_000,
  evidence_ids: [],
  ...patch,
});

const report = (patch: Partial<NonNullable<RuntimeReviewHistory['report']>> = {}) => ({
  summary: 'Approvals took a sixth of the window.',
  finding_ids: ['f-approval', 'f-outside', 'f-gate'],
  change: 'Always allow the migration command',
  baseline: 'Six approvals this morning',
  metric: 'Request to decision p95',
  rollback: 'Any rejected migration',
  disposition: 'experiment' as const,
  recorded_at: at(10, 24),
  ...patch,
});

const review = (patch: Partial<RuntimeReviewHistory> = {}): RuntimeReviewHistory => ({
  session_id: 'analysis-a',
  runtime: 'claude',
  from: at(9, 0),
  to: at(10, 20),
  created_at: at(10, 24),
  state: 'ready',
  report: report(),
  ...patch,
});

const improved = {
  outcome: 'improved' as const,
  baseline: 31.2,
  trial: 6.8,
  evidence: 'turn_7c1e09',
  recorded_at: at(18, 12),
};

const findings = [
  finding('f-approval'),
  finding('f-gate', { kind: 'gate', layer: 'harness', duration_ms: 125_000 }),
];

let command: ReturnType<typeof vi.fn>;
beforeEach(() => {
  // The records are of this day; a window on another day is written with its date.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at(12, 0));
  command = vi.fn(async () => ({ ok: true, value: {} }));
  mock.shell = { openSession: vi.fn(), setMemoryTab: vi.fn(), setScreen: vi.fn() };
  mock.toast = vi.fn(() => '');
  useMemoryView.getState().select(null);
  vi.stubGlobal('window', { pantheon: { command } });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** The card of the one review, rendered with its hooks. */
function card(
  record: RuntimeReviewHistory,
  extra: Partial<Parameters<typeof ReviewRecords>[0]> = {},
) {
  const onFinding = vi.fn();
  const list = ReviewRecords({
    reviews: [record],
    findings,
    stale: false,
    titleOf: (lane) => `session of ${lane}`,
    onFinding,
    ...extra,
  }) as ReactElement<any>;
  const element = named(list, 'ReviewCard');
  const render = element.type as (props: object) => ReactElement<any>;
  return { h: mount(() => render(element.props)), onFinding };
}

const button = (tree: ReactElement<any>, label: string) =>
  find(tree, (n) => n.type === 'button' && text(n.props.children).includes(label));
/** Opens the experiment form of a card and renders it with its hooks. */
function experimentForm(h: HookHost<ReactElement<any>>) {
  button(h.value, zh('trace.reviews.record')).props.onClick();
  h.render();
  const element = named(h.value, 'ExperimentForm');
  const render = element.type as (props: object) => ReactElement<any>;
  const form = mount(() => render(element.props));
  const input = (label: string) => find(form.value, (n) => n.props['aria-label'] === label);
  return { form, input };
}
const sent = () => command.mock.calls.map(([c]: any[]) => [c.type, c.input]);

describe('analysis records', () => {
  it('heads a record with its state, runtime, window and creation time', () => {
    const { h } = card(review());
    const head = find(h.value, (n) => n.props.className === 'rvr-head');
    const chip = find(head, (n) => String(n.props.className).includes('chip'));
    expect([text(chip), chip.props['data-phase']]).toEqual([phase('ready'), 'ready']);
    expect(text(find(head, (n) => n.props.className === 'rvr-win'))).toBe('09:00 – 10:20');
    expect(text(find(head, (n) => n.props.className === 'rvr-rt'))).toBe(
      zhf('trace.reviews.analyzedBy', { runtime: 'Claude', time: '10:24' }),
    );
  });

  it('records an experiment result from the form', async () => {
    const { h } = card(review());
    const toggle = button(h.value, zh('trace.reviews.record'));
    expect(toggle.props['aria-expanded']).toBe(false);
    const { form, input } = experimentForm(h);
    expect(button(h.value, zh('trace.reviews.record')).props['aria-expanded']).toBe(true);
    input(zh('trace.reviews.result')).props.onValueChange('unchanged');
    input(zh('trace.reviews.baselineInput')).props.onChange({ currentTarget: { value: '4.0' } });
    input(zh('trace.reviews.trialInput')).props.onChange({ currentTarget: { value: '0.2' } });
    input(zh('trace.reviews.evidence')).props.onChange({ currentTarget: { value: 'turn_1' } });
    form.render();
    expect(button(form.value, zh('trace.reviews.save')).props.disabled).toBe(false);
    find(form.value, (n) => n.type === 'form').props.onSubmit({ preventDefault() {} });
    await form.flush();
    expect(sent()).toEqual([
      [
        'trace.verify',
        {
          session_id: 'analysis-a',
          outcome: 'unchanged',
          baseline: 4,
          trial: 0.2,
          evidence: 'turn_1',
        },
      ],
    ]);
  });

  it('drafts a memory from an improvement and opens that draft among the memory entries', async () => {
    command.mockResolvedValue({ ok: true, value: { memory_id: 'memory-new' } });
    const { h } = card(review({ verification: improved }));
    button(h.value, zh('trace.reviews.remember')).props.onClick();
    await h.flush();
    expect(sent()).toEqual([['trace.remember', { session_id: 'analysis-a' }]]);
    expect(mock.shell.setMemoryTab).toHaveBeenCalledWith('entries');
    expect(useMemoryView.getState().selectedId).toBe('memory-new');
    expect(mock.shell.setScreen).toHaveBeenCalledWith('memory');
  });
});
