import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { MemorySummary } from '@pantheon/domain';
import { EntryList, type EntryListProps } from '@/screens/memory/EntryList';
import { nodes } from './web-hook-host.js';
import { zh } from './i18n-setup.js';

const NOW = new Date(2026, 10, 13, 15, 0).getTime();
const at = (day: number, hour: number, minute: number) =>
  new Date(2026, 10, day, hour, minute).getTime();

const record = (over: Partial<MemorySummary> & { id: string }): MemorySummary => ({
  revision: 1,
  key: over.id,
  title: `title ${over.id}`,
  summary: `summary ${over.id}`,
  tags: [],
  kind: 'decision',
  state: 'active',
  authority: 'user',
  created_at: at(13, 10, 26),
  indexed: true,
  bytes: 10,
  ...over,
});

const props = (over: Partial<EntryListProps> = {}): EntryListProps => ({
  state: 'active',
  records: [],
  query: '',
  total: 0,
  pageSize: 20,
  indexPending: 0,
  selectedId: null,
  onSelect: vi.fn(),
  hasMore: false,
  loadingMore: false,
  onLoadMore: vi.fn(),
  stale: false,
  onFirstPage: vi.fn(),
  onRestore: vi.fn(),
  busy: false,
  authorTitle: () => undefined,
  ...over,
});

const html = (p: EntryListProps) => renderToStaticMarkup(createElement(EntryList, p));
const tree = (p: EntryListProps) => EntryList(p) as ReactElement<any>;
const options = (p: EntryListProps) => nodes(tree(p)).filter((n) => n.props.role === 'option');

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe('memory entry list', () => {
  it('lists the entries in directory order in one listbox', () => {
    const p = props({
      records: [record({ id: 'a' }), record({ id: 'b' }), record({ id: 'c' })],
      total: 3,
    });
    expect(nodes(tree(p)).some((n) => n.props.role === 'group')).toBe(false);
    expect(options(p).map((n) => n.key)).toEqual(['a', 'b', 'c']);
    expect(html(p)).toContain(`role="listbox" aria-label="${zh('memory.list.label.active')}"`);
  });

  it('selects the entry a row stands for when it is clicked', () => {
    const p = props({ records: [record({ id: 'a' }), record({ id: 'b' })] });
    options(p)[1]!.props.onClick();
    expect(p.onSelect).toHaveBeenCalledWith('b');
  });
});
