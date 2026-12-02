import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DeliveryDispatch, ReviewExperimentReport } from '@pantheon/domain';
import type { DeliveryView, DeliveryHandoffCandidate } from '@pantheon/protocol';
import { find, mount, nodes, text, unmountAll } from './web-hook-host.js';
import { zh } from './i18n-setup.js';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Select } from '@/components/Select';
import { CriteriaInput, DeliveryContract } from '@/screens/project/DeliveryContract';
import { DeliveryDispatches } from '@/screens/project/DeliveryDispatches';
import { DeliveryWatch } from '@/screens/project/DeliveryWatch';
import { DeliveryWriterHandoff } from '@/screens/project/DeliveryWriterHandoff';
import { useShell } from '@/store';
import { CreateDelivery } from '@/screens/project/CreateDelivery';
import { Deliveries, DeliveryDetail } from '@/screens/project/Deliveries';
import { DeliveryHistory } from '@/screens/project/DeliveryHistory';
import { ExperimentCounts, ReviewExperiments } from '@/screens/project/ReviewExperiments';
import { ReviewReceipt } from '@/screens/project/BranchReview';

const mock = vi.hoisted(() => ({
  run: vi.fn(),
  reload: vi.fn(),
  copy: vi.fn(),
  receipt: vi.fn(),
  rows: [] as DeliveryView[],
  dispatches: [] as DeliveryDispatch[],
  reports: [] as ReviewExperimentReport[],
  strategyActive: false,
  candidates: [] as DeliveryHandoffCandidate[],
  sessions: [] as { id: string; project_id: string; title: string }[],
  storage: new Map<string, string>(),
}));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/workbench-sessions', async (actual) => ({
  ...(await actual<object>()),
  useQuery: (_method: string, id: string | null) => ({
    data: id ? mock.candidates : null,
    stale: false,
    error: null,
    reload: mock.reload,
  }),
}));
vi.mock('@/data/commands', () => ({ runCommand: mock.run }));
vi.mock('@/lib/clipboard', () => ({ copyText: mock.copy }));
vi.mock('@/data/changes', async (original) => ({
  ...(await original<object>()),
  useReview: mock.receipt,
}));
vi.mock('@/data/board', () => ({
  useBoard: (select: (s: unknown) => unknown) =>
    select({
      board: { sessions: mock.sessions, projects: [{ id: 'p', roots: ['/one', '/two'] }] },
    }),
}));
vi.mock('@/data/local-storage', async (original) => ({
  ...(await original<object>()),
  readStorage: (key: string) => mock.storage.get(key) ?? null,
  writeStorage: (key: string, value: string) => mock.storage.set(key, value),
}));
vi.mock('@/data/project-read', async (actual) => ({
  ...(await actual<object>()),
  useProjectQuery: (method: string) => ({
    read:
      method === 'project.branches'
        ? [
            { name: 'main', checked_out: true },
            { name: 'feature', checked_out: false },
          ]
        : method === 'project.delivery_dispatches'
          ? mock.dispatches
          : method === 'project.review_experiments'
            ? mock.reports
            : method === 'project.review_strategy_evidence'
              ? { adoptions: mock.strategyActive ? [{ status: 'active' }] : [] }
              : mock.rows,
    stale: false,
    error: null,
    reload: mock.reload,
  }),
}));
vi.mock('@/data/runtime-status', () => ({
  useRuntimeStatus: () => ({
    runtimes: ['codex', 'claude'],
    unavailable: {},
    read: { state: 'ready' },
  }),
}));

const data = (id = 'work'): DeliveryView => ({
  delivery: {
    id,
    revision: 1,
    project_id: 'p',
    title: id,
    root: '/two',
    branch: 'feature',
    target_branch: 'main',
    writer: 'codex',
    reviewer: 'claude',
    created_at: 1,
  },
  stage: 'review',
  next_actor: 'claude',
  can_review: true,
  can_land: false,
  review_id: null,
  reason: null,
  reviews: [],
  landings: [],
  base_sha: 'a'.repeat(40),
  head_sha: 'b'.repeat(40),
  target_sha: 'c'.repeat(40),
});
beforeEach(() => {
  mock.storage.clear();
  mock.run.mockReset();
  mock.reload.mockClear();
  mock.rows = [];
  mock.dispatches = [];
  mock.reports = [];
  mock.strategyActive = false;
  mock.candidates = [];
  mock.sessions = [];
  mock.copy.mockReset().mockResolvedValue(true);
  mock.receipt.mockReset().mockReturnValue({ data: null, stale: false, error: null });
  mock.run.mockResolvedValue({ ok: true, value: { id: 'attempt', review_id: 'attempt' } });
});
afterEach(unmountAll);

it('copies only the bound review rationale and findings or the failed gate for the writer', async () => {
  const v = data();
  const attempt = {
    id: 'current',
    state: 'completed' as const,
    base_sha: v.base_sha,
    head_sha: v.head_sha,
    runtimes: ['claude'],
    verdicts: [
      { at: 1, runtime: 'claude', verdict: 'fail' as const, summary: 'Missing input check' },
    ],
    incomplete: null,
    blocking_findings: 1,
    complete_pass: false,
    started_at: 1,
    ended_at: 2,
  };
  v.stage = 'fix';
  v.next_actor = 'codex';
  v.review_id = attempt.id;
  v.reviews = [
    attempt,
    {
      ...attempt,
      id: 'older',
      head_sha: 'old-sha',
      verdicts: [{ at: 0, runtime: 'claude', verdict: 'pass', summary: 'Obsolete pass' }],
    },
  ];
  mock.receipt.mockReturnValue({
    data: {
      id: 'current',
      findings: [
        {
          status: 'open',
          location: 'src/index.ts:8',
          impact: 'Crash',
          evidence: 'Empty input throws',
        },
      ],
    },
    stale: false,
    error: null,
  });
  const h = mount(() => DeliveryDetail({ view: v, stale: false, reload: mock.reload }));
  const send = () =>
    find(
      h.value,
      (n) => n.type === 'button' && text(n) === zh('project.delivery.copy'),
    ).props.onClick();
  await send();
  expect(mock.copy.mock.calls[0]![0]).toContain('src/index.ts:8 — Crash');
  expect(mock.copy.mock.calls[0]![0]).toContain('Missing input check');
  expect(mock.copy.mock.calls[0]![0]).not.toContain('Obsolete pass');
  v.stage = 'blocked';
  v.reason = 'gate_failed';
  v.landings = [
    {
      id: 'land',
      review_id: 'current',
      state: 'blocked',
      queued_at: 1,
      started_at: 1,
      ended_at: 5,
      gate_started_at: 2,
      gate_finished_at: 4,
      head_sha: v.head_sha,
      target_sha: v.target_sha,
      to_sha: null,
      reason: 'gate_failed',
      gate_results: [
        {
          name: 'typecheck',
          state: 'failed',
          argv: ['tsc'],
          exit_code: 2,
          duration_ms: 1,
          timed_out: false,
          output: 'TS2300 duplicate name',
        },
      ],
    },
  ];
  h.render();
  await send();
  expect(mock.copy.mock.calls[1]![0]).toContain('typecheck (exit 2): TS2300 duplicate name');
  expect(mock.run).not.toHaveBeenCalled();
});

it.each([
  { name: 'legacy delivery', criteria: '', expected: {} },
  {
    name: 'structured draft',
    criteria: 'Reject empty input\nKeep zero',
    expected: { criteria: ['Reject empty input', 'Keep zero'] },
  },
])(
  'creates a $name with the selected root, refs, runtimes and focus',
  async ({ criteria, expected }) => {
    const created = vi.fn();
    const h = mount(() => CreateDelivery({ projectId: 'p', created, cancel: vi.fn() }));
    const select = (name: string, value: string) => {
      find(h.value, (n) => n.type === Select && n.props['aria-label'] === zh(name)).props.onChange(
        value,
      );
      h.render();
    };
    find(h.value, (n) => n.type === 'input').props.onChange({ target: { value: 'New parser' } });
    h.render();
    select('project.delivery.root', '/two');
    select('project.delivery.branch', 'feature');
    select('project.delivery.writer', 'codex');
    select('project.delivery.reviewer', 'claude');
    find(h.value, (n) => n.type === 'textarea').props.onChange({
      target: { value: 'Empty input' },
    });
    h.render();
    find(h.value, (n) => n.type === CriteriaInput).props.change(criteria);
    h.render();
    expect(find(h.value, (n) => n.props.type === 'submit').props.disabled).toBe(false);
    h.value.props.onSubmit({ preventDefault() {} });
    await vi.waitFor(() => expect(created).toHaveBeenCalledWith('attempt'));
    expect(mock.run).toHaveBeenCalledWith(
      'delivery.create',
      {
        project_id: 'p',
        root: '/two',
        branch: 'feature',
        target_branch: 'main',
        title: 'New parser',
        writer: 'codex',
        reviewer: 'claude',
        focus: 'Empty input',
        ...expected,
      },
      null,
    );
  },
);

it('restores the selected work from the authoritative project list without dispatching an action', () => {
  mock.rows = [data('new'), data('saved')];
  mock.storage.set('pantheon.delivery.selection.p', 'saved');
  const panel = mount(() => Deliveries({ projectId: 'p' }));
  expect(find(panel.value, (n) => n.type === DeliveryDetail).props.view.delivery.id).toBe('saved');
  expect(mock.run).not.toHaveBeenCalled();
});

it('asks only the registered reviewer for the whole pinned range and waits for its receipt', async () => {
  const view = data();
  let stale = true;
  const h = mount(() => DeliveryDetail({ view, stale, reload: mock.reload }));
  const start = () =>
    find(h.value, (n) => n.type === 'button' && text(n) === zh('project.delivery.review'));
  expect(start().props.disabled).toBe(true);
  stale = false;
  h.render();
  start().props.onClick();
  await vi.waitFor(() => expect(mock.reload).toHaveBeenCalled());
  h.render();
  expect(mock.run).toHaveBeenCalledWith(
    'review.range',
    {
      root: '/two',
      base: 'refs/heads/main',
      head: 'refs/heads/feature',
      expected_range: { from_sha: view.base_sha, to_sha: view.head_sha },
      runtimes: ['claude'],
      exclude_deleted: false,
      expected_contract_version: 0,
      delivery_id: 'work',
    },
    null,
  );
  expect(start().props.disabled).toBe(true);
});

it('requires the two displayed commits to still match before submitting an ordinary landing', async () => {
  const v = data();
  v.stage = 'land';
  v.can_review = false;
  v.can_land = true;
  const h = mount(() => DeliveryDetail({ view: v, stale: false, reload: mock.reload }));
  const open = () => {
    find(
      h.value,
      (n) => n.type === 'button' && text(n) === zh('project.delivery.land'),
    ).props.onClick();
    h.render();
  };
  const dialog = () => find(h.value, (n) => n.type === ConfirmDialog);
  open();
  expect(nodes(dialog()).some((n) => n.props.title === v.head_sha)).toBe(true);
  expect(nodes(dialog()).some((n) => n.props.title === v.target_sha)).toBe(true);
  expect(text(dialog())).not.toContain(v.head_sha);
  expect(mock.run).not.toHaveBeenCalled();
  v.target_sha = 'e'.repeat(40);
  h.render();
  expect(dialog().props.disabled).toBe(true);
  dialog().props.onConfirm();
  expect(mock.run).not.toHaveBeenCalled();
  dialog().props.onOpenChange(false);
  h.render();
  open();
  dialog().props.onConfirm();
  await vi.waitFor(() =>
    expect(mock.run).toHaveBeenCalledWith(
      'project.land',
      {
        root: '/two',
        branch: 'feature',
        delivery_id: 'work',
        expected_head: v.head_sha,
        expected_target: v.target_sha,
        expected_contract_version: 0,
      },
      null,
    ),
  );
});

it('orders attempts by recorded times and reopens an earlier review by its original ID', () => {
  const v = data();
  const r = {
    id: 'review',
    state: 'completed' as const,
    base_sha: v.base_sha,
    head_sha: v.head_sha,
    runtimes: ['claude'],
    verdicts: [],
    incomplete: null,
    blocking_findings: 0,
    complete_pass: true,
    started_at: 5,
    ended_at: 7,
  };
  v.reviews = [r, { ...r, id: 'retry', started_at: 12, ended_at: 15 }];
  v.landings = [
    {
      id: 'blocked',
      review_id: 'review',
      state: 'blocked',
      queued_at: 8,
      started_at: 9,
      ended_at: 11,
      head_sha: v.head_sha,
      target_sha: v.target_sha,
      to_sha: null,
      reason: 'gate_failed',
      gate_results: [],
      gate_started_at: 9,
      gate_finished_at: 10,
    },
  ];
  const h = mount(() => DeliveryHistory({ view: v }));
  const rows = nodes(h.value).filter((n) => n.type === 'li');
  expect(rows.map((r) => r.key)).toEqual([null, 'review', 'blocked', 'retry']);
  find(rows[1]!, (n) => n.type === 'button').props.onClick();
  h.render();
  expect(find(h.value, (n) => n.type === ReviewReceipt).props.id).toBe('review');
  find(rows[2]!, (n) => n.type === 'button').props.onClick();
  h.render();
  expect(
    nodes(h.value)
      .filter((n) => n.type === ReviewReceipt)
      .map((n) => n.props.id),
  ).toEqual(['review']);
});

it('keeps a local contract draft on concurrent updates and saves without signing it', async () => {
  const view = data();
  view.delivery.focus = 'Legacy focus';
  view.delivery.contract = {
    version: 1,
    criteria: ['Parse input'],
    revised_at: 10,
    accepted: { by: 'engineer', at: 11 },
  };
  const h = mount(() => DeliveryContract({ view, stale: false, reload: mock.reload }));
  const button = (id: string) =>
    find(h.value, (n) => n.type === 'button' && text(n) === zh('project.delivery.' + id));
  const criteria = () => find(h.value, (n) => n.type === CriteriaInput);
  button('editContract').props.onClick();
  h.render();
  expect(criteria().props.value).toBe('Parse input');
  expect(find(h.value, (n) => n.type === 'textarea').props.value).toBe('');
  criteria().props.change(' Parse input \n\nReject empty values ');
  view.delivery.revision++;
  view.delivery.contract = { version: 2, revised_at: 15, criteria: ['Parse file'] };
  h.render();
  expect(button('saveContract').props.disabled).toBe(true);
  expect(criteria().props.value).toContain('Reject empty values');
  button('keepDraft').props.onClick();
  h.render();
  expect(button('saveContract').props.disabled).toBe(false);
  find(h.value, (n) => n.type === 'form').props.onSubmit({ preventDefault() {} });
  await vi.waitFor(() => expect(mock.reload).toHaveBeenCalled());
  expect(mock.run.mock.calls).toEqual([
    [
      'delivery.contract.update',
      { delivery_id: 'work', criteria: ['Parse input', 'Reject empty values'], focus: null },
      2,
    ],
  ]);
  h.render();
  expect(button('acceptContract').props.disabled).toBe(true);
});

it('requires an explicit acceptance of the displayed contract revision and keeps older acceptance receipts', async () => {
  const view = data();
  view.delivery.revision = 7;
  view.contract_history = [
    {
      version: 1,
      revised_at: 2,
      criteria: ['Earlier terms'],
      accepted: { by: 'original engineer', at: 3 },
    },
  ];
  view.delivery.contract = { version: 2, revised_at: 4, criteria: ['New terms'] };
  let stale = true;
  const h = mount(() => DeliveryContract({ view, stale, reload: mock.reload }));
  const accept = () =>
    find(h.value, (n) => n.type === 'button' && text(n) === zh('project.delivery.acceptContract'));
  expect(accept().props.disabled).toBe(true);
  const history = find(h.value, (n) => n.type === 'details');
  const previous = find(
    history,
    (n) => typeof n.type === 'function' && n.type.name === 'ContractTerms',
  );
  expect(text((previous.type as Function)(previous.props))).toContain('original engineer');
  expect(mock.run).not.toHaveBeenCalled();
  stale = false;
  h.render();
  await accept().props.onClick();
  await vi.waitFor(() => expect(mock.reload).toHaveBeenCalled());
  expect(mock.run.mock.calls).toEqual([
    ['delivery.contract.accept', { delivery_id: 'work', version: 2 }, 7],
  ]);
  view.delivery.contract.accepted = { by: 'current engineer', at: 8 };
  view.delivery.revision++;
  h.render();
  expect(
    nodes(h.value).some(
      (n) => n.type === 'button' && text(n) === zh('project.delivery.acceptContract'),
    ),
  ).toBe(false);
});

it('queues only the displayed snapshot, revision-checks cancellation and shows recorded acknowledgements after reload', async () => {
  const view = data();
  view.delivery.contract = {
    version: 3,
    revised_at: 6,
    criteria: ['Validate file'],
    accepted: { by: 'operator', at: 8 },
  };
  let rows: DeliveryDispatch[] = [];
  let locked = true;
  const h = mount(() =>
    DeliveryDispatches({
      view,
      rows,
      locked,
      error: null,
      retry: mock.reload,
      reload: mock.reload,
    }),
  );
  const button = (id: string) =>
    find(h.value, (n) => n.type === 'button' && text(n) === zh('project.delivery.' + id));
  expect(button('queueReview').props.disabled).toBe(true);
  expect(mock.run).not.toHaveBeenCalled();
  locked = false;
  h.render();
  button('queueReview').props.onClick();
  await vi.waitFor(() => expect(mock.reload).toHaveBeenCalled());
  expect(mock.run.mock.calls[0]).toEqual([
    'delivery.dispatch.queue',
    { delivery_id: 'work', base_sha: view.base_sha, head_sha: view.head_sha, contract_version: 3 },
    null,
  ]);
  h.render();
  expect(button('queueReview').props.disabled).toBe(true);
  rows = [
    {
      id: 'attempt',
      revision: 9,
      delivery_id: 'work',
      project_id: 'p',
      contract_version: 3,
      base_sha: view.base_sha!,
      head_sha: view.head_sha!,
      reviewer: 'claude',
      requested_by: 'engineer',
      requested_at: 9,
      state: 'queued',
    },
  ];
  h.render();
  button('cancelDispatch').props.onClick();
  await vi.waitFor(() => expect(mock.reload).toHaveBeenCalledTimes(2));
  expect(mock.run.mock.calls[1]).toEqual([
    'delivery.dispatch.cancel',
    { dispatch_id: 'attempt' },
    9,
  ]);
  rows[0] = { ...rows[0]!, state: 'completed', review_id: 'bound', revision: 10 };
  h.render();
  expect(text(h.value)).not.toContain('确认接收');
  rows[0] = { ...rows[0]!, acknowledged_at: 17 };
  h.render();
  expect(text(h.value)).toContain('确认接收');
  expect(
    nodes(h.value).some(
      (n) => n.type === 'button' && text(n) === zh('project.delivery.cancelDispatch'),
    ),
  ).toBe(false);
  button('dispatchReceipt').props.onClick();
  h.render();
  expect(find(h.value, (n) => n.type === ReviewReceipt).props.id).toBe('bound');
  expect(mock.run).toHaveBeenCalledTimes(2);
});

it('invalidates an open landing confirmation after the contract advances even with the same commits', () => {
  const view = data();
  view.stage = 'land';
  view.can_land = true;
  view.delivery.contract = {
    version: 1,
    criteria: ['Published output'],
    revised_at: 2,
    accepted: { by: 'engineer', at: 3 },
  };
  const h = mount(() => DeliveryDetail({ view, stale: false, reload: mock.reload }));
  find(
    h.value,
    (n) => n.type === 'button' && text(n) === zh('project.delivery.land'),
  ).props.onClick();
  h.render();
  view.delivery.contract = { ...view.delivery.contract, version: 2 };
  h.render();
  const dialog = find(h.value, (n) => n.type === ConfirmDialog);
  expect(dialog.props.disabled).toBe(true);
  dialog.props.onConfirm();
  expect(mock.run).not.toHaveBeenCalled();
});

it('takes no room in the delivery panel until the project has an experiment or the user adds one', () => {
  let wanted = false;
  const h = mount(() => ReviewExperiments({ projectId: 'p', wanted }));
  expect(h.value).toBeNull();
  wanted = true;
  h.render();
  expect(h.value!.props.open).toBe(true);
});

it('starts enrollment only after naming the experiment, stops by revision, and keeps observable sample counts', async () => {
  const h = mount(() => ReviewExperiments({ projectId: 'p', wanted: true }));
  expect(mock.run).not.toHaveBeenCalled();
  h.value!.props.onToggle({ currentTarget: { open: true } });
  h.render();
  const button = (id: string) =>
    find(h.value, (n) => n.type === 'button' && text(n) === zh('project.experiment.' + id));
  expect(button('start').props.disabled).toBe(true);
  find(h.value, (n) => n.type === 'input').props.onChange({
    target: { value: '  Previous findings  ' },
  });
  h.render();
  mock.strategyActive = true;
  h.render();
  expect(button('start').props.disabled).toBe(true);
  find(h.value, (n) => n.type === 'form').props.onSubmit({ preventDefault() {} });
  expect(mock.run).not.toHaveBeenCalled();
  mock.strategyActive = false;
  h.render();
  find(h.value, (n) => n.type === 'form').props.onSubmit({ preventDefault() {} });
  await vi.waitFor(() => expect(mock.reload).toHaveBeenCalled());
  expect(mock.run.mock.calls).toEqual([
    ['review_experiment.start', { project_id: 'p', label: 'Previous findings' }, null],
  ]);
  const empty = {
    enrolled: 0,
    settled: 0,
    passed: 0,
    gate_failed: 0,
    landed: 0,
    measured_tokens: 0,
    input_tokens: 0,
    output_tokens: 0,
  };
  const report: ReviewExperimentReport = {
    experiment: {
      id: 'attempt',
      revision: 4,
      project_id: 'p',
      label: 'Previous findings',
      policy: 'prior_findings_v1',
      started_at: 12,
      started_by: 'engineer',
    },
    arms: {
      control: { ...empty, enrolled: 3, settled: 2, measured_tokens: 1, input_tokens: 400 },
      prior_findings: { ...empty, enrolled: 2 },
    },
    recent: [],
  };
  mock.reports = [report];
  h.render();
  const table = ExperimentCounts({ report });
  const tokens = find(
    table,
    (n) => n.type === 'tr' && text(n).includes(zh('project.experiment.inputTokens')),
  );
  expect(
    nodes(tokens)
      .filter((n) => n.type === 'td' && n.props['data-arm'])
      .map(text),
  ).toEqual(['400', '—']);
  const coverage = find(
    table,
    (n) => n.type === 'tr' && text(n).includes(zh('project.experiment.measured')),
  );
  expect(
    nodes(coverage)
      .filter((n) => n.type === 'td' && n.props['data-arm'])
      .map(text),
  ).toEqual(['1', '0']);
  button('stop').props.onClick();
  await vi.waitFor(() => expect(mock.reload).toHaveBeenCalledTimes(2));
  expect(mock.run.mock.calls[1]).toEqual([
    'review_experiment.stop',
    { experiment_id: 'attempt' },
    4,
  ]);
  report.experiment.stopped_at = 18;
  report.experiment.revision++;
  h.render();
  expect(find(h.value, (n) => n.type === ExperimentCounts).props.report.experiment.id).toBe(
    'attempt',
  );
  expect(
    nodes(h.value).some((n) => n.type === 'button' && text(n) === zh('project.experiment.stop')),
  ).toBe(false);
  expect(mock.run).toHaveBeenCalledTimes(2);
});

it('previews a named existing writer checkout and replays an uncertain offer for exactly the same scope on reopen', async () => {
  const view = data();
  view.stage = 'fix';
  view.review_id = 'rejection';
  view.delivery.contract = {
    version: 2,
    revised_at: 2,
    criteria: ['Keep the exit code'],
    accepted: { by: 'engineer', at: 3 },
  };
  view.can_offer_handoff = true;
  mock.candidates = [
    {
      session_id: 'native-one',
      title: 'Debug',
      runtime: 'codex',
      workspace_path: '/work/candidate',
      branch: 'feature',
      busy: true,
    },
    {
      session_id: 'native-two',
      title: 'Debug',
      runtime: 'codex',
      workspace_path: '/work/secondary',
      branch: 'feature',
      busy: false,
    },
  ];
  const renderer = () => DeliveryWriterHandoff({ view, stale: false, reload: mock.reload });
  let h = mount(renderer);
  const button = (id: string) =>
    find(h.value, (n) => n.type === 'button' && text(n) === zh('project.handoff.' + id));
  const choose = () => {
    find(h.value, (n) => n.type === Select).props.onChange('native-one');
    h.render();
  };
  button('pick').props.onClick();
  h.render();
  choose();
  expect(nodes(h.value).map((n) => n.props?.title)).toEqual(
    expect.arrayContaining(['/work/candidate', view.head_sha, view.target_sha]),
  );
  expect(text(h.value)).not.toContain(view.head_sha);
  expect(text(h.value)).toContain('Keep the exit code');
  expect(text(h.value)).toContain(zh('project.handoff.cost'));
  expect(mock.run).not.toHaveBeenCalled();
  view.head_sha = 'd'.repeat(40);
  h.render();
  expect(button('offer').props.disabled).toBe(true);
  button('offer').props.onClick();
  expect(mock.run).not.toHaveBeenCalled();
  button('refresh').props.onClick();
  h.render();
  choose();
  mock.run.mockResolvedValueOnce({
    ok: false,
    error: { code: 'command_timeout', message: 'Timed out' },
  });
  button('offer').props.onClick();
  await vi.waitFor(() => expect(mock.run).toHaveBeenCalledTimes(1));
  const envelope = mock.run.mock.calls[0]!;
  expect(envelope).toEqual([
    'delivery.handoff.offer',
    {
      delivery_id: 'work',
      session_id: 'native-one',
      contract_version: 2,
      expected_head: view.head_sha,
      expected_target: view.target_sha,
      review_id: 'rejection',
    },
    1,
    { idempotencyKey: expect.any(String) },
  ]);
  h = mount(renderer);
  button('pick').props.onClick();
  h.render();
  choose();
  button('offer').props.onClick();
  await vi.waitFor(() => expect(mock.run).toHaveBeenCalledTimes(2));
  expect(mock.run.mock.calls[1]).toEqual(envelope);
});

it('reads stored native receipt, later writer reply and recall independently and links the exact receiving session', async () => {
  const view = data();
  view.can_offer_handoff = false;
  view.handoffs = [
    {
      id: 'offer',
      revision: 4,
      delivery_id: 'work',
      project_id: 'p',
      session_id: 'bound-native',
      runtime: 'codex',
      workspace_path: '/work/one',
      branch: 'feature',
      contract_version: 1,
      expected_head: view.head_sha!,
      expected_target: view.target_sha!,
      requested_by: 'engineer',
      requested_at: 1,
      state: 'delivered',
      sent_at: 2,
      delivered_at: 3,
    },
  ];
  const h = mount(() => DeliveryWriterHandoff({ view, stale: false, reload: mock.reload }));
  const button = (id: string) =>
    find(h.value, (n) => n.type === 'button' && text(n) === zh('project.handoff.' + id));
  expect(text(h.value)).toContain('运行时已接收，等写手答复');
  expect(text(h.value)).not.toContain('已接受');
  expect(mock.run).not.toHaveBeenCalled();
  const open = vi.spyOn(useShell.getState(), 'openProjectSession').mockImplementation(() => {});
  try {
    button('open').props.onClick();
    expect(open).toHaveBeenCalledWith('p', 'bound-native');
    button('recall').props.onClick();
    await vi.waitFor(() => expect(mock.reload).toHaveBeenCalled());
    expect(mock.run.mock.calls[0]).toEqual([
      'delivery.handoff.recall',
      { handoff_id: 'offer' },
      4,
      { idempotencyKey: expect.any(String) },
    ]);
    view.handoffs[0] = {
      ...view.handoffs[0]!,
      state: 'recalled',
      revision: 6,
      recalled_at: 5,
      reply: 'accepted',
      reply_at: 6,
    };
    h.render();
    expect(text(h.value)).toContain('已接受');
    expect(text(h.value)).toContain(zh('project.handoff.sentRecall'));
    expect(
      nodes(h.value).some((n) => n.type === 'button' && text(n) === zh('project.handoff.recall')),
    ).toBe(false);
    const reopened = mount(() =>
      DeliveryWriterHandoff({ view, stale: false, reload: mock.reload }),
    );
    expect(text(reopened.value)).toContain('已撤回');
    expect(mock.run).toHaveBeenCalledTimes(1);
  } finally {
    open.mockRestore();
  }
});

it.each([
  {
    state: 'unknown',
    reason: 'native_delivery_unknown',
    status: '是否送达未知',
    hint: '请打开接收会话',
  },
  {
    state: 'unconfirmed',
    reason: 'no_explicit_reply',
    status: '没有写手明确回条',
    hint: '未收到明确接受或拒绝的回条',
  },
  { state: 'failed', reason: 'native_rejected', status: '交接失败', hint: '原生运行时拒绝' },
] as const)(
  'keeps $state visible after reopening a delivery at a later stage without automatically sending again',
  ({ state, reason, status, hint }) => {
    const view = data();
    view.stage = 'landed';
    view.handoffs = [
      {
        id: 'older-offer',
        revision: 3,
        delivery_id: 'work',
        project_id: 'p',
        session_id: 'original',
        runtime: 'codex',
        workspace_path: '/work/old',
        branch: 'feature',
        contract_version: 2,
        expected_head: 'a'.repeat(40),
        expected_target: 'b'.repeat(40),
        requested_by: 'engineer',
        requested_at: 1,
        state,
        reason,
      },
    ];
    const h = mount(() => DeliveryWriterHandoff({ view, stale: false, reload: mock.reload }));
    expect(text(h.value)).toContain(status);
    expect(text(h.value)).toContain(hint);
    expect(
      nodes(h.value).some(
        (n) =>
          n.type === 'button' &&
          n.props.title === 'original' &&
          text(n) === zh('project.handoff.open'),
      ),
    ).toBe(true);
    expect(text(h.value)).not.toContain('已接受');
    expect(
      nodes(h.value).some((n) => n.type === 'button' && text(n) === zh('project.handoff.offer')),
    ).toBe(false);
    expect(mock.run).not.toHaveBeenCalled();
  },
);

it('links the projected next writer session from the summary and returns ownership to the user after recall', () => {
  const view = data();
  view.stage = 'writing';
  view.next_actor = 'codex';
  view.next_session_id = 'selected-native-session';
  mock.sessions = [
    { id: 'other', project_id: 'p', title: 'Other writer' },
    { id: view.next_session_id, project_id: 'p', title: 'Parser checkout' },
  ];
  const h = mount(() => DeliveryDetail({ view, stale: false, reload: mock.reload }));
  const header = () => find(h.value, (n) => n.type === 'header');
  const button = () => find(header(), (n) => n.type === 'button');
  expect(text(button())).toContain('Parser checkout');
  expect(button().props['aria-label']).toContain(view.next_session_id);
  const open = vi.spyOn(useShell.getState(), 'openProjectSession').mockImplementation(() => {});
  try {
    button().props.onClick();
    expect(open).toHaveBeenCalledWith('p', 'selected-native-session');
    mock.sessions = [];
    h.render();
    expect(text(button())).toBe(view.next_session_id.slice(0, 8));
    view.next_actor = 'user';
    view.next_session_id = null;
    h.render();
    expect(text(header())).toContain('下一位：你');
    expect(nodes(header()).some((n) => n.type === 'button')).toBe(false);
    expect(mock.run).not.toHaveBeenCalled();
  } finally {
    open.mockRestore();
  }
});

it('authorizes a future commit review only after an explicit writer reply and pins the handoff, reviewer, contract, ref tips and deadline', async () => {
  const view = data();
  view.stage = 'writing';
  view.can_arm_watch = true;
  view.delivery.contract = {
    version: 2,
    criteria: ['Test parser'],
    revised_at: 3,
    accepted: { at: 4, by: 'operator' },
  };
  view.handoffs = [
    {
      id: 'accepted',
      revision: 3,
      project_id: 'p',
      delivery_id: 'work',
      session_id: 'writer-3',
      runtime: 'codex',
      workspace_path: '/worktree',
      branch: 'feature',
      contract_version: 2,
      expected_head: view.head_sha!,
      expected_target: view.target_sha!,
      state: 'delivered',
      requested_by: 'operator',
      requested_at: 1,
    },
  ];
  const h = mount(() => DeliveryWatch({ view, stale: false, dispatches: [], reload: mock.reload }));
  const button = (id: string) =>
    find(h.value, (n) => n.type === 'button' && text(n) === zh('project.watch.' + id));
  expect(
    nodes(h.value).some((n) => n.type === 'button' && text(n) === zh('project.watch.setup')),
  ).toBe(false);
  view.handoffs[0] = { ...view.handoffs[0]!, state: 'accepted', reply: 'accepted', reply_at: 3 };
  h.render();
  button('setup').props.onClick();
  h.render();
  const hover = nodes(h.value).map((n) => n.props?.title);
  for (const sha of [view.head_sha!, view.target_sha!]) {
    expect(text(h.value)).not.toContain(sha);
    expect(text(h.value)).toContain(sha.slice(0, 8));
  }
  expect(hover).toEqual(expect.arrayContaining([view.head_sha, view.target_sha, 'writer-3']));
  expect(text(h.value)).toContain('Claude');
  const field = () => find(h.value, (n) => n.type === 'input' && n.props.type === 'datetime-local');
  const expiry = field().props.value;
  field().props.onChange({ target: { value: '2000-01-01T00:00' } });
  h.render();
  expect(button('arm').props.disabled).toBe(true);
  field().props.onChange({ target: { value: expiry } });
  h.render();
  view.target_sha = 'new-target';
  h.render();
  expect(button('arm').props.disabled).toBe(true);
  button('arm').props.onClick();
  expect(mock.run).not.toHaveBeenCalled();
  view.target_sha = view.handoffs[0].expected_target;
  h.render();
  button('arm').props.onClick();
  await vi.waitFor(() => expect(mock.reload).toHaveBeenCalled());
  expect(mock.run.mock.calls).toEqual([
    [
      'delivery.watch.arm',
      {
        delivery_id: 'work',
        handoff_id: 'accepted',
        contract_version: 2,
        expected_head: view.head_sha,
        expected_target: view.target_sha,
        expires_at: new Date(expiry).getTime(),
      },
      1,
    ],
  ]);
});

it('cancels queued watch dispatch by the authorization revision and links the exact receipt after an unknown delivery', async () => {
  const view = data();
  view.watches = [
    {
      id: 'watch-history',
      revision: 4,
      delivery_id: 'work',
      project_id: 'p',
      handoff_id: 'hand',
      session_id: 'writer',
      reviewer: 'claude',
      root: '/two',
      branch: 'feature',
      target_branch: 'main',
      contract_version: 2,
      armed_source_sha: view.head_sha!,
      armed_target_sha: view.target_sha!,
      requested_by: 'operator',
      armed_at: 5,
      expires_at: 20,
      observed_base_sha: view.base_sha!,
      observed_head_sha: 'observed-head',
      state: 'consumed',
      dispatch_id: 'dispatch',
      dispatch_state: 'queued',
    },
  ];
  const h = mount(() => DeliveryWatch({ view, stale: false, dispatches: [], reload: mock.reload }));
  const button = (id: string) =>
    find(h.value, (n) => n.type === 'button' && text(n) === zh('project.watch.' + id));
  expect(nodes(h.value).map((n) => n.props?.title)).toContain('watch-history');
  expect(
    nodes(h.value).some(
      (n) => n.type === 'code' && String(n.props.title).endsWith('..observed-head'),
    ),
  ).toBe(true);
  expect(mock.run).not.toHaveBeenCalled();
  button('cancel').props.onClick();
  await vi.waitFor(() => expect(mock.reload).toHaveBeenCalled());
  expect(mock.run.mock.calls).toEqual([
    ['delivery.watch.cancel', { watch_id: 'watch-history' }, 4],
  ]);
  view.watches[0] = {
    ...view.watches[0]!,
    dispatch_state: 'unknown',
    review_id: 'captured-review',
  };
  h.render();
  expect(text(h.value)).toContain('审查送达待核实');
  expect(
    nodes(h.value).some((n) => n.type === 'button' && text(n) === zh('project.watch.cancel')),
  ).toBe(false);
  button('receipt').props.onClick();
  h.render();
  expect(find(h.value, (n) => n.type === ReviewReceipt).props.id).toBe('captured-review');
});
