import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { Store } from '@pantheon/store';

it('reads pending outbox rows through a partial index in queue order', () => {
  const cache = path.resolve('node_modules/.cache');
  mkdirSync(cache, { recursive: true });
  const root = mkdtempSync(path.join(cache, 'store-outbox-index-'));
  const store = new Store(path.join(root, 'control.sqlite'));
  try {
    const completed = store.enqueue('session.turn', {});
    store.mark(completed, 'done');
    const sent = store.enqueue('session.turn', {});
    store.mark(sent, 'sent');
    const first = store.enqueue('session.turn', { turn_id: 'first' });
    const second = store.enqueue('session.turn', { turn_id: 'second' });
    const plan = store.db
      .prepare("EXPLAIN QUERY PLAN SELECT * FROM outbox WHERE state='pending' ORDER BY rowid")
      .all()
      .map((row) => row.detail)
      .join('\n');
    expect(plan).toContain('USING INDEX outbox_pending');
    expect(plan).not.toContain('TEMP B-TREE');
    expect(store.db.prepare('PRAGMA index_list(outbox)').all()).toContainEqual(
      expect.objectContaining({ name: 'outbox_pending', partial: 1 }),
    );
    expect(store.pending().map((job) => job.id)).toEqual([first, second]);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
