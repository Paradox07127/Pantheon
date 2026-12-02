import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type {
  DeliveryCoordinator,
  DeliveryCoordinatorBatch,
  DeliveryCoordinatorRuntimeView,
  DeliveryInboxDecision,
  DeliveryInboxView,
} from '@pantheon/domain';
import type { DeliveryView } from '@pantheon/protocol';
import {
  CoordinatorDecision,
  CoordinatorInbox,
  CoordinatorProfile,
} from '@/screens/project/CoordinatorInbox';
import { CoordinatorWake } from '@/screens/project/CoordinatorWake';
import { DeliveryWriterHandoff } from '@/screens/project/DeliveryWriterHandoff';
import { DeliveryWatch } from '@/screens/project/DeliveryWatch';
import { ReviewReceipt } from '@/screens/project/BranchReview';
import { Select } from '@/components/Select';
import { useShell } from '@/store';
import { find, mount, nodes, text, unmountAll } from './web-hook-host.js';
import { zh } from './i18n-setup.js';

const mock = vi.hoisted(() => ({
  run: vi.fn(),
  query: vi.fn(),
  reload: vi.fn(),
  candidates: [
    {
      session_id: 'native-writer',
      title: 'Parse',
      runtime: 'codex',
      branch: 'parser',
      workspace_path: '/repo-writer',
      busy: false,
    },
  ],
}));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/commands', () => ({ runCommand: mock.run }));
vi.mock('@/data/project-read', async (actual) => ({
  ...(await actual<object>()),
  useProjectQuery: mock.query,
}));
vi.mock('@/data/workbench-sessions', async (actual) => ({
  ...(await actual<object>()),
  useQuery: () => ({ data: mock.candidates, stale: false, error: null, reload: mock.reload }),
}));
vi.mock('@/data/board', () => ({
  useBoard: (select: (s: unknown) => unknown) =>
    select({ board: { sessions: [], projects: [{ id: 'p', roots: ['/repo'] }] } }),
}));
const profile: DeliveryCoordinator = {
  id: 'co',
  revision: 2,
  name: 'Jun',
  project_id: 'p',
  owner_principal_id: 'engineer',
  delivery_ids: null,
  scope_generation: 3,
  created_at: 1,
  updated_at: 2,
};
const decision = (): DeliveryInboxDecision => ({
  id: 'need',
  revision: 4,
  seq: 22,
  project_id: 'p',
  delivery_id: 'delivery',
  title: 'Parser',
  root: '/repo',
  branch: 'parser',
  target_branch: 'main',
  writer: 'codex',
  reviewer: 'claude',
  contract_version: 2,
  contract_accepted_at: 1,
  kind: 'choose_writer',
  status: 'open',
  source_table: 'reviews',
  source_id: 'failed-review',
  source_revision: 7,
  created_at: 8,
  head_sha: 'head',
  target_sha: 'target',
  base_sha: 'base',
  session_id: null,
  review_id: 'failed-review',
  handoff_id: null,
  watch_id: null,
  landing_id: null,
  dispatch_id: null,
  adoption_id: 'signed-strategy',
  evidence_id: 'evidence',
  next_actor: 'user',
  reason: null,
  actions: ['offer_handoff'],
});
const delivery = (): DeliveryView => ({
  delivery: {
    id: 'delivery',
    revision: 10,
    project_id: 'p',
    title: 'Parser',
    root: '/repo',
    branch: 'parser',
    target_branch: 'main',
    writer: 'codex',
    reviewer: 'claude',
    created_at: 1,
    contract: {
      version: 2,
      criteria: ['test all command flags'],
      revised_at: 2,
      accepted: { at: 3, by: 'engineer' },
    },
  },
  stage: 'fix',
  next_actor: 'user',
  head_sha: 'head',
  target_sha: 'target',
  base_sha: 'base',
  can_review: false,
  can_land: false,
  can_offer_handoff: true,
  review_id: 'failed-review',
  reason: 'review_failed',
  reviews: [],
  landings: [],
});
const runtime = (): DeliveryCoordinatorRuntimeView => ({
  binding: {
    id: 'p',
    revision: 6,
    project_id: 'p',
    coordinator_id: 'co',
    session_id: 'private-reader',
    runtime: 'codex',
    generation: 8,
    created_at: 1,
  },
  runtimes: ['codex'],
  policy: null,
  batches: [],
  wait_reason: 'wake_disabled',
});
const batch = (id: string, state: DeliveryCoordinatorBatch['state']): DeliveryCoordinatorBatch => ({
  id,
  revision: 3,
  state,
  session_id: 'previous-session',
  turn_id: 'turn-' + id,
  project_id: 'p',
  coordinator_id: 'co',
  scope_generation: 2,
  binding_generation: 3,
  policy_revision: 2,
  runtime: 'codex',
  decision_ids: ['frozen-decision'],
  batch_hash: 'batch-hash',
  created_at: 1,
});
const query = (read: unknown) => ({ read, stale: false, error: null, reload: mock.reload });
const button = (tree: ReactNode, id: string) =>
  find(
    tree,
    (n) =>
      n.type === 'button' && text(n) === zh(id.includes('.') ? id : 'project.coordinator.' + id),
  );
const field = (tree: ReactNode, key: string) =>
  find(
    find(tree, (n) => n.type === 'label' && text(n).includes(zh('project.coordinator.' + key))),
    (n) => n.type === 'input',
  );
const form = (tree: ReactNode) =>
  find(tree, (n) => n.type === 'form').props.onSubmit({ preventDefault: vi.fn() });
beforeEach(() => {
  mock.run.mockReset().mockResolvedValue({ ok: true, value: {} });
  mock.query.mockReset();
  mock.reload.mockReset();
});
afterEach(() => {
  unmountAll();
  vi.restoreAllMocks();
});

it('reads the scoped durable inbox to decide whether to show it and pages by the returned exclusive cursor', () => {
  const view: DeliveryInboxView = {
    coordinator: profile,
    items: [decision()],
    next_cursor: 20,
    has_more: true,
  };
  mock.query.mockImplementation((_m, id) => query(id ? view : null));
  const h = mount(() =>
    CoordinatorInbox({
      projectId: 'p',
      deliveries: [delivery()],
      stale: false,
      refreshDeliveries: mock.reload,
      wanted: false,
    }),
  );
  expect(mock.query.mock.lastCall?.slice(0, 2)).toEqual(['project.delivery_inbox', 'p']);
  find(h.value, (n) => n.type === 'details').props.onToggle({ currentTarget: { open: true } });
  h.render();
  expect(mock.query.mock.lastCall?.[3]).toEqual({ status: 'open' });
  button(h.value, 'older').props.onClick();
  h.render();
  expect(mock.query.mock.lastCall?.[3]).toEqual({ status: 'open', before: '20' });
  find(h.value, (n) => n.type === Select).props.onChange('superseded');
  h.render();
  expect(mock.query.mock.lastCall?.[3]).toEqual({ status: 'superseded' });
  expect(mock.run).not.toHaveBeenCalled();
});

it('takes no room until the project has a coordinator or decisions, and opens when the user adds it', () => {
  const view: DeliveryInboxView = {
    coordinator: null,
    items: [],
    next_cursor: null,
    has_more: false,
  };
  mock.query.mockImplementation(() => query(view));
  let wanted = false;
  const h = mount(() =>
    CoordinatorInbox({
      projectId: 'p',
      deliveries: [delivery()],
      stale: false,
      refreshDeliveries: mock.reload,
      wanted,
    }),
  );
  expect(h.value).toBeNull();
  wanted = true;
  h.render();
  expect(find(h.value, (n) => n.type === 'details').props.open).toBe(true);
});

it('saves an explicit named subset and protects a concurrent scope edit', async () => {
  let saved: DeliveryCoordinator | null = null;
  const h = mount(() =>
    CoordinatorProfile({
      projectId: 'p',
      profile: saved,
      deliveries: [delivery()],
      locked: false,
      reload: mock.reload,
    }),
  );
  field(h.value, 'name').props.onChange({ target: { value: '  Jun  ' } });
  h.render();
  find(h.value, (n) => n.type === Select).props.onChange('deliveries');
  h.render();
  expect(button(h.value, 'save').props.disabled).toBe(true);
  find(h.value, (n) => n.props.type === 'checkbox').props.onChange({ target: { checked: true } });
  h.render();
  form(h.value);
  await h.flush();
  expect(mock.run.mock.calls).toEqual([
    [
      'delivery.coordinator.set',
      { project_id: 'p', name: 'Jun', delivery_ids: ['delivery'] },
      null,
    ],
  ]);
  saved = { ...profile, delivery_ids: ['delivery'] };
  h.render();
  button(h.value, 'edit').props.onClick();
  h.render();
  saved.revision++;
  h.render();
  expect(button(h.value, 'save').props.disabled).toBe(true);
  form(h.value);
  expect(mock.run).toHaveBeenCalledTimes(1);
});

it('keeps a read decision open, lets the user inspect its source and handle it even if Git is unavailable', async () => {
  const item = decision();
  const open = vi.spyOn(useShell.getState(), 'openProjectDelivery').mockImplementation(() => {});
  const h = mount(() =>
    CoordinatorDecision({
      item,
      view: undefined,
      locked: false,
      deliveryStale: true,
      reload: mock.reload,
    }),
  );
  expect(button(h.value, 'previewHandoff').props.disabled).toBe(true);
  button(h.value, 'openDelivery').props.onClick();
  expect(open).toHaveBeenCalledWith('p', 'delivery');
  button(h.value, 'reviewReceipt').props.onClick();
  h.render();
  expect(find(h.value, (n) => n.type === ReviewReceipt).props.id).toBe('failed-review');
  expect(text(h.value)).toContain('signed-strategy');
  expect(mock.run).not.toHaveBeenCalled();
  button(h.value, 'project.watch.markRead').props.onClick();
  await h.flush();
  item.read_at = 12;
  h.render();
  expect(text(h.value)).toContain('待处理');
  expect(button(h.value, 'done').props.disabled).toBe(false);
  button(h.value, 'done').props.onClick();
  await h.flush();
  expect(mock.run.mock.calls).toEqual([
    ['delivery.inbox.read', { project_id: 'p', decision_id: 'need' }, 4],
    ['delivery.inbox.done', { project_id: 'p', decision_id: 'need' }, 4],
  ]);
  item.status = 'done';
  item.resolved_by = { kind: 'user', id: 'engineer', command_id: 'handle-receipt', at: 14 };
  h.render();
  expect(text(h.value)).toContain('handle-receipt');
  expect(
    nodes(h.value).some((n) => n.type === 'button' && text(n) === zh('project.coordinator.done')),
  ).toBe(false);
});

it('uses two independent user confirmations tied to exactly the source decisions and commits', async () => {
  const item = decision(),
    view = delivery();
  const h = mount(() =>
    CoordinatorDecision({ item, view, locked: false, deliveryStale: false, reload: mock.reload }),
  );
  button(h.value, 'previewHandoff').props.onClick();
  h.render();
  let part = find(h.value, (n) => n.type === DeliveryWriterHandoff);
  const writing = mount(() => DeliveryWriterHandoff(part.props));
  find(writing.value, (n) => n.type === Select).props.onChange('native-writer');
  writing.render();
  expect(mock.run).not.toHaveBeenCalled();
  button(writing.value, 'project.handoff.offer').props.onClick();
  await writing.flush();
  expect(mock.run.mock.calls[0]).toEqual([
    'delivery.handoff.offer',
    {
      delivery_id: 'delivery',
      session_id: 'native-writer',
      contract_version: 2,
      expected_head: 'head',
      expected_target: 'target',
      review_id: 'failed-review',
      decision_id: 'need',
      decision_revision: 4,
    },
    10,
    { idempotencyKey: expect.any(String) },
  ]);
  item.id = 'watch-decision';
  item.revision = 6;
  item.kind = 'authorize_watch';
  item.handoff_id = 'accepted';
  item.actions = ['arm_watch'];
  view.can_arm_watch = true;
  view.handoffs = [
    {
      id: 'accepted',
      revision: 3,
      project_id: 'p',
      delivery_id: 'delivery',
      session_id: 'native-writer',
      runtime: 'codex',
      workspace_path: '/repo-writer',
      branch: 'parser',
      contract_version: 2,
      expected_head: 'head',
      expected_target: 'target',
      review_id: 'failed-review',
      state: 'accepted',
      reply: 'accepted',
      requested_by: 'engineer',
      requested_at: 1,
    },
  ];
  h.render();
  button(h.value, 'previewWatch').props.onClick();
  h.render();
  part = find(h.value, (n) => n.type === DeliveryWatch);
  const watching = mount(() => DeliveryWatch(part.props));
  expect(nodes(watching.value).map((n) => n.props?.title)).toContain('native-writer');
  expect(mock.run).toHaveBeenCalledTimes(1);
  button(watching.value, 'project.watch.arm').props.onClick();
  await watching.flush();
  expect(mock.run.mock.calls[1]).toEqual([
    'delivery.watch.arm',
    {
      delivery_id: 'delivery',
      handoff_id: 'accepted',
      contract_version: 2,
      expected_head: 'head',
      expected_target: 'target',
      expires_at: expect.any(Number),
      decision_id: 'watch-decision',
      decision_revision: 6,
    },
    10,
  ]);
  view.head_sha = 'different';
  h.render();
  expect(button(h.value, 'previewWatch').props.disabled).toBe(true);
  expect(nodes(h.value).some((n) => n.type === DeliveryWatch)).toBe(false);
});

it('binds a dedicated session without authorizing a wake, then pins the two generations, deadline and UTC quiet period', async () => {
  const view = runtime(),
    binding = view.binding!;
  view.binding = null;
  mock.query.mockImplementation(() => query(view));
  const h = mount(() => CoordinatorWake({ projectId: 'p', coordinator: profile }));
  expect(text(h.value)).toContain(zh('project.coordinator.inboxOnly'));
  expect(mock.run).not.toHaveBeenCalled();
  find(h.value, (n) => n.type === Select).props.onChange('codex');
  h.render();
  button(h.value, 'bind').props.onClick();
  await h.flush();
  expect(mock.run.mock.calls[0]).toEqual([
    'delivery.coordinator.bind',
    { project_id: 'p', runtime: 'codex' },
    null,
  ]);
  view.binding = binding;
  h.render();
  button(h.value, 'setupWake').props.onClick();
  h.render();
  expect(text(h.value)).not.toContain(binding.session_id);
  expect(button(h.value, 'openSession')).toBeTruthy();
  expect(mock.run).toHaveBeenCalledTimes(1);
  field(h.value, 'quietStart').props.onChange({ target: { value: '22:00' } });
  h.render();
  expect(button(h.value, 'enableWake').props.disabled).toBe(true);
  field(h.value, 'quietEnd').props.onChange({ target: { value: '07:00' } });
  h.render();
  const expires = new Date(field(h.value, 'deadline').props.value).getTime();
  form(h.value);
  await h.flush();
  expect(mock.run.mock.calls[1]).toEqual([
    'delivery.coordinator.policy',
    {
      project_id: 'p',
      settings: {
        expected_binding_generation: 8,
        expected_scope_generation: 3,
        expires_at: expires,
        max_turns_per_day: 1,
        min_interval_seconds: 300,
        quiet_start_utc: 1320,
        quiet_end_utc: 420,
      },
    },
    null,
  ]);
  view.policy = {
    id: 'p',
    revision: 4,
    project_id: 'p',
    binding_generation: 8,
    scope_generation: 3,
    expires_at: expires,
    enabled: true,
    max_turns_per_day: 1,
    min_interval_seconds: 300,
  };
  h.render();
  button(h.value, 'setupWake').props.onClick();
  h.render();
  binding.generation++;
  h.render();
  expect(button(h.value, 'enableWake').props.disabled).toBe(true);
  form(h.value);
  expect(mock.run).toHaveBeenCalledTimes(2);
  button(h.value, 'disableWake').props.onClick();
  await h.flush();
  expect(mock.run.mock.calls[2]).toEqual([
    'delivery.coordinator.policy',
    { project_id: 'p', settings: null },
    4,
  ]);
});

it('shows delivery and explicit acknowledgement separately and closes only queued or unknown batches', async () => {
  const view = runtime();
  view.wait_reason = 'project_budget_history_incomplete';
  view.batches = [
    { ...batch('queued', 'queued') },
    { ...batch('sent', 'delivered'), sent_at: 3, delivered_at: 4 },
    { ...batch('uncertain', 'unknown'), sent_at: 3 },
    { ...batch('closed', 'cancelled'), sent_at: 3, acknowledged_at: 12 },
  ];
  mock.query.mockImplementation(() => query(view));
  const open = vi.spyOn(useShell.getState(), 'openProjectSession').mockImplementation(() => {});
  const h = mount(() => CoordinatorWake({ projectId: 'p', coordinator: profile }));
  const row = (id: string) =>
    find(h.value, (n) => n.type === 'article' && n.props['aria-label'] === id);
  expect(text(h.value)).toContain('项目预算历史不完整');
  expect(text(row('sent'))).toContain('等待协调员签收');
  expect(text(row('closed'))).toContain('明确签收');
  expect(text(row('uncertain'))).toContain('不会自动重发');
  expect(text(row('uncertain'))).toContain('frozen-decision');
  button(row('uncertain'), 'openBatch').props.onClick();
  expect(open).toHaveBeenCalledWith('p', 'previous-session');
  expect(mock.run).not.toHaveBeenCalled();
  button(row('uncertain'), 'closeUnknown').props.onClick();
  await h.flush();
  button(row('queued'), 'cancelBatch').props.onClick();
  await h.flush();
  expect(mock.run.mock.calls).toEqual(
    ['uncertain', 'queued'].map((batch_id) => [
      'delivery.coordinator.batch.cancel',
      { project_id: 'p', batch_id },
      3,
    ]),
  );
});
