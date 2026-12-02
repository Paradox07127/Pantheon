import { afterEach, expect, it, vi } from 'vitest';
import type { MemoryJob } from '@pantheon/domain';
import { find, named, nodes, text, mount, unmountAll } from './web-hook-host.js';
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);
import { DeliveryList, EntriesFooter, type DeliverySession } from '@/screens/memory/EntriesFooter';
import { zh } from './i18n-setup.js';

const NOW = new Date(2026, 10, 13, 10, 30, 0).getTime();
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});

const session = (
  id: string,
  delivered: boolean,
  memory_tool = true,
  runtime = 'claude',
): DeliverySession => ({
  id,
  title: `title of ${id}`,
  delivered,
  prepared: delivered,
  memory_tool,
  stale: false,
  runtime,
});
const SESSIONS = [
  session('lead', true),
  session('review', true, true, 'codex'),
  session('worker', false),
  session('frontend', false, false, 'agy'),
];
const job = (patch: Partial<MemoryJob>): MemoryJob =>
  ({
    id: 'job-1',
    revision: 1,
    project_id: 'project-a',
    signature: 'sig-now',
    state: 'done',
    attempts: 1,
    created_at: NOW - 60_000,
    ...patch,
  }) as MemoryJob;

function footer(
  directory: Partial<Parameters<typeof EntriesFooter>[0]['directory']> = {},
  sessions = SESSIONS,
) {
  const calls = { open: vi.fn(), overview: vi.fn(), retry: vi.fn() };
  const h = mount(() =>
    EntriesFooter({
      directory: {
        signature: 'sig-now',
        jobs: [],
        document_ready: false,
        index_pending: 0,
        ...directory,
      },
      sessions,
      onOpenSession: calls.open,
      onOpenOverview: calls.overview,
      onRetryDocument: calls.retry,
    }),
  );
  return { h, calls };
}

it('groups the delivery list into delivered, waiting and no memory tool, and opens a session from its row', () => {
  const open = vi.fn();
  const tree = DeliveryList({ sessions: SESSIONS, onOpenSession: open });
  const heads = nodes(tree).filter((n) => n.props.className === 'mef-h');
  expect(heads.map(text)).toEqual(['已送达2', '等下一轮1', '这个会话没有记忆工具1']);
  const rows = nodes(tree).filter((n) => n.type === 'button');
  expect(rows.map(text)).toEqual([
    'title of lead',
    'title of review',
    'title of worker',
    'title of frontend',
  ]);
  expect(rows.map((r) => named(r, 'RuntimeGlyph').props.runtime)).toEqual([
    'claude',
    'codex',
    'claude',
    'agy',
  ]);
  rows[2]!.props.onClick();
  expect(open).toHaveBeenCalledWith('worker');
});

it('alerts that the progress document failed, with the attempts, the error and a retry', () => {
  vi.useFakeTimers({ now: NOW });
  const { h, calls } = footer({
    jobs: [job({ state: 'failed', attempts: 3, error: 'lease expired' })],
  });
  const alert = find(h.value, (n) => n.props.role === 'alert');
  expect(text(alert)).toContain('进度文档生成失败，试了 3 次');
  expect(text(find(alert, (n) => n.props.className === 'mef-err'))).toBe('lease expired');
  const retry = find(alert, (n) => n.type === 'button');
  expect(text(retry)).toBe(zh('memory.status.retry'));
  retry.props.onClick();
  expect(calls.retry).toHaveBeenCalledOnce();
});
