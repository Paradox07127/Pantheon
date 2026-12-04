import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DeliveryDispatch, ReviewExperimentReport } from '@pantheon/domain';
import type { DeliveryView, DeliveryHandoffCandidate } from '@pantheon/protocol';
import { Dialog } from '../../apps/web/node_modules/@base-ui/react/dialog';
import { find, mount, nodes, text, unmountAll } from './web-hook-host.js';
import { zh } from './i18n-setup.js';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Select } from '@/components/Select';
import { CriteriaInput } from '@/screens/project/DeliveryContract';
import { CreateDelivery } from '@/screens/project/CreateDelivery';
import { Deliveries, DeliveriesDrawer, DeliveryDetail } from '@/screens/project/Deliveries';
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

it('lays the deliveries over the page in a drawer that closes on Escape or its button and hands focus back to the trigger', () => {
  const trigger = { current: null };
  const page = { current: null };
  const change = vi.fn();
  const drawer = mount(() =>
    DeliveriesDrawer({ open: true, onOpenChange: change, container: page, finalFocus: trigger }),
  );
  const root = find(drawer.value, (n) => n.type === Dialog.Root);
  expect(root.props.open).toBe(true);
  expect(find(drawer.value, (n) => n.type === Dialog.Portal).props.container).toBe(page);
  const popup = find(drawer.value, (n) => n.type === Dialog.Popup);
  expect(popup.props['aria-label']).toBe(zh('project.delivery.title'));
  expect(popup.props.finalFocus).toBe(trigger);
  root.props.onOpenChange(false, { reason: 'escape-key' });
  expect(change).toHaveBeenCalledWith(false);
  const panel = mount(() => Deliveries({ projectId: 'p' }));
  expect(
    nodes(panel.value).some(
      (n) => n.type === Dialog.Close && n.props['aria-label'] === zh('project.delivery.close'),
    ),
  ).toBe(true);
});
