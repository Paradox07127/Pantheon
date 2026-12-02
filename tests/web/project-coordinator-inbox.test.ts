import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type {
  DeliveryCoordinator,
  DeliveryInboxDecision,
  DeliveryInboxView,
} from '@pantheon/domain';
import type { DeliveryView } from '@pantheon/protocol';
import { CoordinatorInbox, CoordinatorProfile } from '@/screens/project/CoordinatorInbox';
import { Select } from '@/components/Select';
import { find, mount, text, unmountAll } from './web-hook-host.js';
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
