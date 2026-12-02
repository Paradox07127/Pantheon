import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { MemoryGraph } from '@pantheon/domain';
import type { EntryItem } from '@/screens/memory/EntryDetail';
import {
  GraphDetailView,
  graphRelations,
  type GraphDetailViewProps,
} from '@/screens/memory/GraphDetail';
import { find, text } from './web-hook-host.js';
import { zh } from './i18n-setup.js';

// Noon today, so a minute earlier is still today whenever the test runs.
const now = new Date().setHours(12, 0, 0, 0);

const nodes: MemoryGraph['nodes'] = [
  { id: 'center', label: 'Dedupe by request key', kind: 'decision', state: 'active' },
  { id: 'basis', label: 'Incident review', kind: 'report', state: 'active' },
  { id: 'old', label: 'Dedupe by order', kind: 'decision', state: 'archived' },
  { id: 'load', label: 'Load test', kind: 'report', state: 'active' },
  { id: 'replay', label: 'Replay test', kind: 'report', state: 'draft' },
  { id: 'loose', label: 'Unrelated note', kind: 'note', state: 'active' },
  {
    id: 'source:file',
    label: 'dedupe.ts',
    kind: 'source',
    source_kind: 'file',
    uri: 'packages/pay/src/dedupe.ts',
  },
  {
    id: 'source:url',
    label: 'Key guide',
    kind: 'source',
    source_kind: 'url',
    uri: 'https://docs.example.com/keys',
  },
  {
    id: 'session:s1',
    label: 'Review session',
    kind: 'source',
    source_kind: 'session',
    uri: 'session:s1',
  },
];
const edge = (from: string, to: string, kind: MemoryGraph['edges'][number]['kind']) => ({
  id: `${from}-${kind}-${to}`,
  from,
  to,
  kind,
});
const edges: MemoryGraph['edges'] = [
  edge('center', 'basis', 'depends_on'),
  edge('load', 'center', 'depends_on'),
  edge('replay', 'center', 'depends_on'),
  edge('center', 'old', 'supersedes'),
  edge('center', 'source:file', 'source'),
  edge('center', 'source:url', 'source'),
  edge('center', 'session:s1', 'source'),
  edge('loose', 'basis', 'depends_on'),
  edge('loose', 'source:file', 'source'),
];

const item = {
  id: 'center',
  revision: 2,
  project_id: 'pay',
  key: 'refund.dedupe',
  title: 'Dedupe by request key',
  summary: 'One refund per request key.',
  kind: 'decision',
  state: 'active',
  authority: 'user',
  author: 'user',
  body_hash: 'h',
  dependencies: ['basis'],
  based_on: 'b'.repeat(64),
  created_at: now - 3_600_000,
  committed_at: now - 60_000,
  version: 2,
  text: 'body',
  reference_status: [
    { kind: 'file', uri: 'packages/pay/src/dedupe.ts', status: 'unchanged' },
    { kind: 'url', uri: 'https://docs.example.com/keys', status: 'unverified' },
  ],
} as EntryItem;

const props = (extra: Partial<GraphDetailViewProps> = {}): GraphDetailViewProps => ({
  memoryId: 'center',
  nodes,
  edges,
  item,
  writers: [{ id: 's1', title: 'Review session' }],
  error: null,
  onRetry: () => {},
  onFocus: () => {},
  onOpenEntry: () => {},
  onClose: () => {},
  ...extra,
});
const html = (p: GraphDetailViewProps) => renderToStaticMarkup(createElement(GraphDetailView, p));
const plain = (markup: string) => markup.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('memory graph relations', () => {
  it('reads what the memory rests on, what rests on it, what it replaced and its sources', () => {
    const r = graphRelations('center', nodes, edges);
    expect(r.dependencies.map((n) => n.id)).toEqual(['basis']);
    expect(r.dependents.map((n) => n.id)).toEqual(['load', 'replay']);
    expect(r.replaced.map((n) => n.id)).toEqual(['old']);
    expect(r.sources.map((n) => n.id)).toEqual(['source:file', 'source:url']);
  });
});

describe('memory graph detail', () => {
  it('groups the relations with their counts, and marks a replaced memory archived', () => {
    const text = plain(html(props()));
    expect(text).toMatch(/它依据的 1 Incident review /);
    expect(text).toMatch(/依据它的 2 Load test Replay test /);
    expect(text).toMatch(/它替代的 1 Dedupe by order 已归档 /);
    expect(text).not.toContain('Unrelated note');
  });

  it('focuses a related node, opens the entry and closes from the head', () => {
    const onFocus = vi.fn();
    const onOpenEntry = vi.fn();
    const onClose = vi.fn();
    const tree = GraphDetailView(props({ onFocus, onOpenEntry, onClose }));
    for (const id of ['basis', 'replay', 'old', 'source:file'])
      find(tree, (n) => n.props['data-id'] === id).props.onClick();
    expect(onFocus.mock.calls).toEqual([['basis'], ['replay'], ['old'], ['source:file']]);
    find(tree, (n) => n.props['aria-label'] === zh('memory.graphSide.close')).props.onClick();
    expect(onClose).toHaveBeenCalled();
    find(
      tree,
      (n) => n.type === 'button' && text(n) === zh('memory.graphSide.open'),
    ).props.onClick();
    expect(onOpenEntry).toHaveBeenCalledWith('center');
  });
});
