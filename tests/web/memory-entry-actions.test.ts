import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { MemoryItem } from '@pantheon/domain';
import { EntryActions, type EntryActionsProps } from '@/screens/memory/EntryActions';
import { PendingCard, type PendingCardProps } from '@/screens/memory/PendingCard';
import { find } from './web-hook-host.js';
import { zh } from './i18n-setup.js';

const hour = 3_600_000;
// Noon today, so a minute earlier is still today whenever the test runs.
const now = new Date().setHours(12, 0, 0, 0);
const record = (id: string, extra: Partial<MemoryItem> = {}): MemoryItem => ({
  id,
  revision: 1,
  project_id: 'pay',
  key: 'idempotency-store',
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
const first = record('v1', {
  committed_at: now - 72 * hour,
  superseded_by: 'v2',
  archived_at: now - 60_000,
});
const second = record('v2', {
  state: 'active',
  reason: undefined,
  committed_at: now - 48 * hour,
  text: 'Store keys in Redis.\nKeep them 24 hours.\nWrite with SET NX.',
});
const draft = record('d1', {
  state: 'draft',
  reason: undefined,
  committed_at: undefined,
  authority: 'agent_reported',
  author_session_id: 'sess',
  created_at: now - 60_000,
  based_on: '3f9a1c2e'.padEnd(64, '0'),
  text: 'Store keys in Redis.\nKeep them 72 hours.\nWrite with SET NX.',
});

const plain = (markup: string) => markup.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

const actionProps = (extra: Partial<EntryActionsProps> = {}): EntryActionsProps => ({
  item: second,
  versions: [first, second, draft],
  onCommit: vi.fn(),
  onDiscard: vi.fn(),
  onRewrite: vi.fn(),
  onRetract: vi.fn(),
  onRestore: vi.fn(),
  onOpen: vi.fn(),
  ...extra,
});
const actionsHtml = (p: EntryActionsProps) => renderToStaticMarkup(createElement(EntryActions, p));
const button = (tree: ReturnType<typeof EntryActions>, label: string) =>
  find(tree, (n) => n.type === 'button' && plain(renderToStaticMarkup(n)).trim() === label);

describe('memory entry actions', () => {
  it('offers to confirm or discard a draft', () => {
    const p = actionProps({ item: draft });
    const out = actionsHtml(p);
    expect(plain(out).trim()).toBe(
      `${zh('memory.actions.commit')} ${zh('memory.actions.discard')}`,
    );
    const tree = EntryActions(p);
    button(tree, zh('memory.actions.commit')).props.onClick();
    expect(p.onCommit).toHaveBeenCalled();
  });

  it('says which version replaced an archived one and offers to restore it as a draft', () => {
    const p = actionProps({ item: first });
    const out = actionsHtml(p);
    expect(plain(out)).toMatch(/被第 2 版替代 \d\d:\d\d/);
    expect(plain(out)).toMatch(/恢复为草稿 要再确认一次才生效 *$/);
    const tree = EntryActions(p);
    button(tree, '被第 2 版替代').props.onClick();
    button(tree, zh('memory.actions.restore')).props.onClick();
    expect(p.onOpen).toHaveBeenCalledWith('v2');
    expect(p.onRestore).toHaveBeenCalled();
  });
});

const cardProps = (extra: Partial<PendingCardProps> = {}): PendingCardProps => ({
  item: draft,
  versions: [first, second, draft],
  signature: '3f9a1c2e'.padEnd(64, '0'),
  author: { title: 'Refund idempotency', runtime: 'codex' },
  onCommit: vi.fn(),
  onDiscard: vi.fn(),
  onOpen: vi.fn(),
  onRewrite: vi.fn(),
  onOpenSession: vi.fn(),
  ...extra,
});
const cardHtml = (p: PendingCardProps) => renderToStaticMarkup(createElement(PendingCard, p));
// A runtime glyph's title comes before the label.
const cardButton = (tree: ReturnType<typeof PendingCard>, label: string) =>
  find(
    tree,
    (n) =>
      n.type === 'button' &&
      plain(renderToStaticMarkup(n))
        .trim()
        .replace(/^Codex /, '') === label,
  );

describe('pending memory card', () => {
  it('confirms, discards or opens the details', () => {
    const p = cardProps();
    expect(plain(cardHtml(p))).toMatch(/确认生效 丢弃 打开详情 $/);
    const tree = PendingCard(p);
    cardButton(tree, zh('memory.pending.commit')).props.onClick();
    cardButton(tree, zh('memory.pending.open')).props.onClick();
    expect(p.onCommit).toHaveBeenCalled();
    expect(p.onOpen).toHaveBeenCalled();
  });
});
