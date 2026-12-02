import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { MemoryContext, MemoryDirectory, MemoryItem } from '@pantheon/domain';
import { find, named } from './web-hook-host.js';
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector({ events: [] }), { getState: () => ({}) }),
}));
vi.mock('@/store', () => ({ useShell: Object.assign(() => null, { getState: () => ({}) }) }));
import { OverviewMemoryView, type OverviewMemoryData } from '@/screens/memory/OverviewMemory';
import { AgentContextBody } from '@/screens/memory/AgentContextDialog';
import { PendingCard } from '@/screens/memory/PendingCard';

const NOW = new Date(2026, 10, 13, 12, 0).getTime();
const at = (h: number, m: number) => new Date(2026, 10, 13, h, m).getTime();
const noop = () => {};
const actions = {
  onPreview: noop,
  onEntries: noop,
  onEntry: noop,
  onSession: noop,
  onMaintain: noop,
  onCommit: noop,
  onDiscard: noop,
  onRewrite: noop,
  onRetry: noop,
};

const item = (kind: MemoryItem['kind'], title: string, text = `${title} body`): MemoryItem =>
  ({ id: title, kind, key: title, title, text, state: 'active' }) as MemoryItem;

const context = (extra: Partial<MemoryContext> = {}): MemoryContext => ({
  epoch: 14,
  signature: 'sig',
  items: [
    item('decision', 'Keep idempotency keys for a day'),
    item('decision', 'Verify callbacks on the raw body'),
    item('report', 'Refund state table'),
    item('note', 'Staging first'),
  ],
  omitted: 2,
  bytes: 8412,
  ...extra,
});

const directory = (extra: Partial<MemoryDirectory> = {}): MemoryDirectory => ({
  epoch: 14,
  records: [],
  signature: 'sig',
  total: 0,
  index_pending: 0,
  facets: { tags: [] },
  budget: { used_bytes: 9100, limit_bytes: 12000 },
  counts: { active: 4, draft: 3, archived: 1 },
  jobs: [
    {
      id: 'job',
      revision: 1,
      project_id: 'p',
      signature: 'sig',
      state: 'done',
      attempts: 1,
      created_at: at(10, 20),
      completed_at: at(10, 31),
      body_hash: 'h',
    },
  ],
  sessions: [
    { id: 's1', title: 'lead', delivered: true, prepared: true, memory_tool: true, stale: false },
    {
      id: 's2',
      title: 'callbacks',
      delivered: false,
      prepared: false,
      memory_tool: true,
      stale: true,
    },
    {
      id: 's3',
      title: 'front end',
      delivered: false,
      prepared: false,
      memory_tool: false,
      stale: false,
    },
  ],
  document_ready: true,
  ...extra,
});

const data = (extra: Partial<OverviewMemoryData> = {}): OverviewMemoryData => ({
  directory: directory(),
  context: context(),
  contextError: null,
  directoryError: null,
  recentError: null,
  pendingError: null,
  recent: [
    {
      at: at(10, 31),
      kind: 'committed',
      memory_id: 'm1',
      memory_kind: 'decision',
      key: 'k1',
      title: 'Keep keys',
      actor: 'user',
    },
    {
      at: at(9, 52),
      kind: 'archived',
      memory_id: 'm2',
      memory_kind: 'report',
      key: 'k2',
      title: 'Old survey',
      actor: 'user',
    },
    {
      at: at(9, 40),
      kind: 'restored',
      memory_id: 'm3',
      memory_kind: 'decision',
      key: 'k3',
      title: 'Diff threshold',
      actor: 'user',
    },
    {
      at: at(9, 18),
      kind: 'proposed',
      memory_id: 'm4',
      memory_kind: 'note',
      key: 'k4',
      title: 'State table',
      actor: 'agent',
    },
  ],
  drafts: { count: 3, oldest: NOW - 3_600_000 },
  runtimes: { s1: 'claude', s2: 'codex', s3: 'agy' },
  titles: {},
  pending: [],
  now: NOW,
  ...extra,
});

const plain = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('overview memory panel', () => {
  it('wires a pending card to confirm, discard, open details and the proposing session', () => {
    const draft = {
      ...item('note', 'Staging first'),
      state: 'draft',
      based_on: 'old',
      author_session_id: 's2',
      created_at: at(9, 0),
    } as MemoryItem;
    const calls: unknown[][] = [];
    const spy =
      (name: string) =>
      (...args: unknown[]) =>
        calls.push([name, ...args]);
    const view = OverviewMemoryView({
      data: data({
        pending: [{ item: draft, versions: [draft], rejected: true, busy: true }],
      }),
      actions: {
        ...actions,
        onCommit: spy('commit'),
        onDiscard: spy('discard'),
        onEntry: spy('entry'),
        onSession: spy('session'),
        onRewrite: spy('rewrite'),
      },
    });
    const pending = named(view, 'Pending');
    const card = find((pending.type as any)(pending.props), (n) => n.type === PendingCard);
    expect(card.props).toMatchObject({ item: draft, signature: 'sig', rejected: true, busy: true });
    card.props.onCommit();
    card.props.onDiscard();
    card.props.onOpen();
    card.props.onRewrite();
    card.props.onOpenSession();
    expect(calls).toEqual([
      ['commit', draft],
      ['discard', draft],
      ['entry', 'Staging first'],
      ['rewrite', draft],
      ['session', 's2'],
    ]);
  });
});

describe('what agents get now dialog', () => {
  it('groups decisions, reports and notes, leaving the left-out count to the head', () => {
    const html = renderToStaticMarkup(createElement(AgentContextBody, { context: context() }));
    const words = plain(html);
    expect(words).toContain(
      '决定 2 Keep idempotency keys for a day Keep idempotency keys for a day body',
    );
    expect(words).toContain('报告 1 Refund state table');
    expect(words).not.toContain('放不下');
    expect(words).toContain('笔记 1 Staging first');
  });
});
