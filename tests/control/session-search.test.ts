import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, expect, it } from 'vitest';
import { Store } from '@pantheon/store';
import type { Session, SessionTurn, Workspace } from '@pantheon/domain';
import { SessionSearch } from '../../packages/control/src/session-search.js';
import { eventually } from '../helpers.js';

const opened: { index: SessionSearch; store: Store }[] = [];
afterEach(async () => {
  for (const { index, store } of opened.splice(0)) {
    await index.close();
    store.close();
  }
});
function fixture(store = new Store(':memory:'), reindexGapMs = 0) {
  const index = new SessionSearch(store, reindexGapMs);
  opened.push({ index, store });
  const session = (id: string, title = 'Conversation', project_id = 'project') =>
    store.insert<Session>('sessions', {
      id,
      revision: 1,
      project_id,
      title,
      runtime: 'fixture',
      state: 'open',
      turn_count: 0,
    });
  const message = (session: Session, id: string, text: string, at: number) => {
    const turn = store.insert<SessionTurn>('session_turns', {
      id,
      revision: 1,
      project_id: session.project_id,
      session_id: session.id,
      kind: 'send',
      input: text,
      delivery: 'delivered',
      state: 'completed',
    });
    store.db
      .prepare(
        'INSERT INTO events(event_id,kind,aggregate_id,aggregate_revision,project_id,causation_id,created_at,payload) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run(`queued-${id}`, 'turn.queued', id, 1, session.project_id, '', at, '{}');
    return turn;
  };
  const agent = (session: Session, turn: SessionTurn, text: string) =>
    store.event('agent.message.delta', session, session.project_id, {
      kind: 'message.delta',
      turn_id: turn.id,
      text,
    });
  const search = (text: string, project_id?: string, limit = 20) =>
    index.search({ text, project_id, limit });
  const ready = () => eventually(() => search('query').indexing_complete);
  return { store, index, session, message, agent, search, ready };
}

it('finds titles, branches, user input and assembled agent replies but excludes tools and thinking', async () => {
  const f = fixture();
  const root = mkdtempSync(path.resolve('search-branch-'));
  try {
    expect(
      spawnSync('git', ['init', '--quiet', '--initial-branch=branch-needle'], { cwd: root }).status,
    ).toBe(0);
    const session = f.session('session', 'Title needle');
    f.store.insert<Workspace>('workspaces', {
      id: 'workspace',
      revision: 1,
      project_id: session.project_id,
      path: root,
      kind: 'in_place',
      owner: 'user',
      ownership_epoch: 1,
    });
    f.store.update('sessions', { ...session, workspace_id: 'workspace' }, session.revision);
    const turn = f.message(session, 'turn', 'User needle', 1000);
    f.agent(session, turn, 'Agent nee');
    f.agent(session, turn, 'dle');
    f.store.event('agent.tool.started', session, session.project_id, { input: 'tool-secret' });
    f.store.event('agent.tool.completed', session, session.project_id, { output: 'tool-secret' });
    f.store.event('agent.reasoning', session, session.project_id, { text: 'thinking-secret' });
    await f.ready();
    expect(f.search('needle').hits.map((hit) => hit.kind)).toEqual([
      'title',
      'branch',
      'message',
      'message',
    ]);
    expect(f.search('User needle').hits[0]).toMatchObject({
      session_id: session.id,
      project_id: session.project_id,
      title: session.title,
      kind: 'message',
      turn_id: turn.id,
      speaker: 'user',
      at: new Date(1000).toISOString(),
      archived: false,
    });
    expect(f.search('Agent needle').hits[0]).toMatchObject({
      turn_id: turn.id,
      speaker: 'agent',
    });
    expect(f.search('tool-secret').hits).toEqual([]);
    expect(f.search('thinking-secret').hits).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('reads a session worktree branch with git that refuses metadata the session planted', async () => {
  const f = fixture();
  const root = mkdtempSync(path.resolve('search-branch-'));
  try {
    expect(
      spawnSync('git', ['init', '--quiet', '--initial-branch=branch-needle'], { cwd: root }).status,
    ).toBe(0);
    // A commondir beside .git/config points git at configuration the session wrote.
    writeFileSync(path.join(root, '.git', 'commondir'), '.\n');
    const session = f.session('session', 'Title needle');
    f.store.insert<Workspace>('workspaces', {
      id: 'workspace',
      revision: 1,
      project_id: session.project_id,
      path: root,
      kind: 'in_place',
      owner: 'user',
      ownership_epoch: 1,
    });
    f.store.update('sessions', { ...session, workspace_id: 'workspace' }, session.revision);
    await f.ready();
    expect(f.search('needle').hits.map((hit) => hit.kind)).toEqual(['title']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
