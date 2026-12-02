import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { MemoryItem, MemorySummary } from '@pantheon/domain';
import { diffLines } from '@/lib/text-diff';
import { EntryDetail, type EntryDetailProps } from '@/screens/memory/EntryDetail';
import { find } from './web-hook-host.js';
import { zh } from './i18n-setup.js';

describe('line diff', () => {
  it('keeps unchanged lines and puts removed lines before the added ones', () => {
    expect(diffLines('keep\nold\ntail\n', 'keep\nnew one\nnew two\ntail\n')).toEqual([
      { kind: 'same', text: 'keep' },
      { kind: 'del', text: 'old' },
      { kind: 'add', text: 'new one' },
      { kind: 'add', text: 'new two' },
      { kind: 'same', text: 'tail' },
    ]);
  });
});

const hour = 3_600_000;
// Noon today, so a minute earlier is still today whenever the test runs.
const now = new Date().setHours(12, 0, 0, 0);
const record = (id: string, extra: Partial<MemoryItem> = {}): MemoryItem => ({
  id,
  revision: 1,
  project_id: 'pay',
  key: 'webhook-signature',
  title: `Title ${id}`,
  kind: 'decision',
  state: 'archived',
  reason: 'superseded',
  authority: 'user',
  author: 'user',
  body_hash: 'h',
  dependencies: [],
  based_on: 'b'.repeat(64),
  created_at: now - 50 * hour,
  committed_at: now - 50 * hour,
  text: 'old body',
  ...extra,
});
const summary = (id: string, extra: Partial<MemorySummary> = {}): MemorySummary => ({
  id,
  revision: 1,
  key: id,
  title: `Summary ${id}`,
  summary: '',
  tags: [],
  kind: 'report',
  state: 'active',
  authority: 'agent_reported',
  created_at: now,
  indexed: true,
  bytes: 10,
  ...extra,
});

const first = record('v1', { committed_at: now - 72 * hour, created_at: now - 72 * hour });
const second = record('v2', { committed_at: now - 48 * hour, created_at: now - 48 * hour });
const third = record('v3', {
  state: 'active',
  reason: undefined,
  committed_at: now - 60_000,
  created_at: now - 2 * hour,
  text: 'Read the **raw** body first.\n\n- keep it',
  reference_status: [
    { kind: 'file', uri: 'src/webhooks/signature.ts', status: 'changed' },
    { kind: 'file', uri: 'src/middleware/body.ts', status: 'unchanged' },
    { kind: 'url', uri: 'https://docs.example.com/signature', status: 'unverified' },
  ],
} as Partial<MemoryItem>);

const props = (extra: Partial<EntryDetailProps> = {}): EntryDetailProps => ({
  item: third,
  versions: [first, third, second],
  dependencies: [summary('review')],
  dependents: [summary('tolerance', { kind: 'decision' })],
  footer: createElement('button', { type: 'button' }, 'footer action'),
  onOpen: () => {},
  onTag: () => {},
  onClose: () => {},
  ...extra,
});
const html = (p: EntryDetailProps) => renderToStaticMarkup(createElement(EntryDetail, p));
const plain = (markup: string) => markup.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('memory entry detail', () => {
  it('heads a current entry with its kind, state, author, key, version and commit time', () => {
    const out = html(props());
    expect(out).toContain(`aria-label="${zh('memory.detail.label')}"`);
    expect(out).toContain(`aria-label="${zh('memory.detail.close')}"`);
    const text = plain(out);
    expect(text).toContain('Title v3');
    for (const chip of [
      zh('memory.detail.kind.decision'),
      zh('memory.detail.state.active'),
      zh('memory.detail.byUser'),
    ])
      expect(text).toContain(chip);
    expect(text).toContain('webhook-signature');
    expect(text).toContain('第 3 版');
    expect(text).toMatch(/\d\d:\d\d/);
  });

  it('opens a related entry or version and closes from the head', () => {
    const onOpen = vi.fn();
    const onClose = vi.fn();
    const tree = EntryDetail(props({ onOpen, onClose }));
    find(tree, (n) => n.props['aria-label'] === zh('memory.detail.close')).props.onClick();
    expect(onClose).toHaveBeenCalled();
    find(tree, (n) => n.props['data-id'] === 'tolerance').props.onClick();
    find(tree, (n) => n.props['data-id'] === 'v2').props.onClick();
    expect(onOpen.mock.calls).toEqual([['tolerance'], ['v2']]);
  });
});
