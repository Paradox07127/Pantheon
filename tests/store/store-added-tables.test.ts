import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { Store } from '@pantheon/store';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('adds the channel table to a database made before it existed and keeps the old rows', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-added-tables-'));
  roots.push(root);
  const file = path.join(root, 'control.sqlite');
  const created = new Store(file);
  created.insert('sessions', { id: 'session-1', revision: 1, title: 'Ship the export' });
  created.close();
  const old = new DatabaseSync(file);
  old.exec('DROP TABLE channel_messages');
  const version = old.prepare('PRAGMA user_version').get()!.user_version;
  old.close();

  const store = new Store(file);
  try {
    expect(store.db.prepare('PRAGMA user_version').get()!.user_version).toBe(version);
    expect(store.get('sessions', 'session-1')).toEqual({
      id: 'session-1',
      revision: 1,
      title: 'Ship the export',
    });
    const message = { id: 'message-1', revision: 1, project_id: 'project-1', text: 'Hello' };
    store.insert('channel_messages', message);
    expect(store.list('channel_messages')).toEqual([message]);
  } finally {
    store.close();
  }
});
