import { expect, it, vi } from 'vitest';
import { workbenchFixture } from './workbench-fixture.js';
import { user } from '../helpers.js';
import type { MemorySummary } from '@pantheon/domain';

async function catalogFixture() {
  const f = await workbenchFixture();
  const save = (key: string, text: string, extra: Record<string, unknown> = {}, commit = true) => {
    const draft = f.call<any>('memory.propose', {
      project_id: f.project.id,
      kind: 'note',
      key,
      text,
      ...extra,
    });
    return commit ? f.call<any>('memory.commit', { memory_id: draft.id }, draft.revision) : draft;
  };
  const directory = (filters: Record<string, unknown> = {}) =>
    (f.control as any).memoryRead(user, f.project.id, filters);
  return { ...f, save, directory };
}

it('pages a metadata-only directory and reads one selected version on demand', async () => {
  const f = await catalogFixture();
  for (let i = 0; i < 5; i++)
    f.save('note-' + i, 'Long body '.repeat(500), { title: 'Record ' + i, tags: ['manual'] });
  const valid = vi.spyOn(f.control.files, 'valid');
  const page = f.directory({ limit: 2 });
  expect(page.records).toHaveLength(2);
  expect(page.records[0]).not.toHaveProperty('text');
  expect(valid).not.toHaveBeenCalled();
  const next = f.directory({ limit: 2, cursor: page.next_cursor });
  expect(new Set([...page.records, ...next.records].map((r: any) => r.id)).size).toBe(4);
  const detail = (f.control as any).memoryItem(user, f.project.id, page.records[0].id);
  expect(detail.text).toBe('Long body '.repeat(500));
  expect(valid).toHaveBeenCalledTimes(1);
});

it('searches short Chinese text and exact metadata without opening artifact bodies', async () => {
  const f = await catalogFixture();
  const wanted = f.save('storage-rule', '项目数据库使用本地 SQLite，旧版本保留供审计。', {
    title: '数据存储',
    summary: '本地数据库与审计',
    tags: ['数据库', 'manual'],
  });
  f.save('unrelated', 'Remote rendering notes');
  const valid = vi.spyOn(f.control.files, 'valid');
  for (const q of ['库', '数据库', 'SQLite', 'storage-rule', '数据存储']) {
    const result = f.call<any>('memory.search', { project_id: f.project.id, q });
    expect(result.items[0].id).toBe(wanted.id);
    expect(result.items[0].reasons.length).toBeGreaterThan(0);
    expect(result.items[0]).not.toHaveProperty('text');
  }
  expect(valid).not.toHaveBeenCalled();
  expect(
    f.call<any>('memory.search', { project_id: f.project.id, q: '', tag: 'missing' }).items,
  ).toEqual([]);
});

it('bounds the graph and keeps shared tags as optional tag nodes, not dependency edges', async () => {
  const f = await catalogFixture();
  const a = f.save('root', 'Root note', { tags: ['shared'] });
  for (let i = 0; i < 12; i++)
    f.save('child-' + i, 'Related note', { dependencies: [a.id], tags: ['shared'] });
  const graph = (f.control as any).memoryGraph(user, {
    project_id: f.project.id,
    memory_id: a.id,
    depth: 2,
    max_nodes: 5,
    include_tags: true,
  });
  expect(graph.nodes.length).toBeLessThanOrEqual(5);
  expect(graph.truncated).toBe(true);
  expect(
    graph.edges.every(
      (e: any) =>
        graph.nodes.some((n: any) => n.id === e.from) &&
        graph.nodes.some((n: any) => n.id === e.to),
    ),
  ).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(graph))).toBeLessThanOrEqual(48000);
  const tags = f.call<any>('memory.related' as any, {
    project_id: f.project.id,
    memory_id: a.id,
    relation: 'tag',
  });
  expect(tags.items[0].reasons).toContain('shared_tag:shared');
});

it('backfills legacy archived text in bounded batches even behind corrupt bodies', async () => {
  const { unlinkSync } = await import('node:fs');
  const { join } = await import('node:path');
  const f = await catalogFixture();
  for (let i = 0; i < 17; i++) {
    const r = f.save('corrupt-' + i, 'unique corrupt text ' + i);
    f.call('memory.archive', { memory_id: r.id }, r.revision);
    unlinkSync(join(f.control.files.directory, r.body_hash));
  }
  const valid = f.save('legacy', '历史数据库索引', {}, false);
  f.store.db.prepare('DELETE FROM memory_search').run();
  expect(f.directory({ state: 'all' }).index_pending).toBe(18);
  const read = vi.spyOn(f.control.files, 'valid');
  expect(f.directory({ state: 'draft' }).records[0]).toMatchObject({
    title: 'legacy',
    summary: '',
    tags: [],
    indexed: false,
  });
  expect(read).not.toHaveBeenCalled();
  await f.control.tick();
  await f.control.tick();
  expect(
    f.call<any>('memory.search', { project_id: f.project.id, state: 'draft', q: '数据库' }).items[0]
      .id,
  ).toBe(valid.id);
  expect(f.directory({ state: 'all' }).index_pending).toBe(17);
  expect(f.call<any>('memory.search', { project_id: f.project.id, q: '数据库' }).items).toEqual([]);
});

it('preserves authoritative file references and reports changed or unavailable originals', async () => {
  const { writeFileSync, symlinkSync } = await import('node:fs');
  const { join } = await import('node:path');
  const f = await catalogFixture();
  const r = f.save('manual', 'Reviewed manual excerpt', {
    references: [
      { kind: 'file', uri: 'answer.txt' },
      { kind: 'url', uri: 'https://example.com/manual' },
    ],
  });
  expect(
    (f.control.memoryItem(user, f.project.id, r.id) as any).reference_status.map(
      (s: any) => s.status,
    ),
  ).toEqual(['unchanged', 'unverified']);
  writeFileSync(join(f.source, 'answer.txt'), 'x'.repeat(2_000_001));
  expect((f.control.memoryItem(user, f.project.id, r.id) as any).reference_status[0].status).toBe(
    'changed',
  );
  expect(f.call<any>('memory.get', { memory_id: r.id }).text).toBe('Reviewed manual excerpt');
  symlinkSync(f.root, join(f.source, 'escape'));
  expect(() =>
    f.save('outside', 'Bad source', {
      references: [{ kind: 'file', uri: 'escape/state/control.sqlite' }],
    }),
  ).toThrowError(expect.objectContaining({ code: 'scope_violation' }));
  expect(() =>
    f.save('missing', 'Bad source', { references: [{ kind: 'file', uri: 'missing.md' }] }),
  ).toThrowError(expect.objectContaining({ code: 'invalid_input' }));
});

it('returns recent lifecycle events newest first without record text or other projects', async () => {
  const f = await catalogFixture();
  const r = f.save('recent-note', 'Private record body', { title: 'Recent title' });
  f.call('memory.archive', { memory_id: r.id }, r.revision);
  const restored = f.call<any>(
    'memory.restore',
    {
      memory_id: r.id,
    },
    f.store.must<any>('memory_records', r.id).revision,
  );
  f.store.event('memory.proposed', { id: 'other-memory', revision: 1 }, 'other-project', {});
  const recent = (f.control as any).memoryRecent(user, f.project.id, 10);
  expect(recent.items.map((e: any) => e.kind)).toEqual([
    'restored',
    'archived',
    'committed',
    'proposed',
  ]);
  expect(recent.items.map((e: any) => e.memory_id)).toEqual([restored.id, r.id, r.id, r.id]);
  for (const event of recent.items) {
    expect(event).toMatchObject({
      key: 'recent-note',
      title: 'Recent title',
      actor: user.id,
      memory_kind: 'note',
    });
    if (event.memory_id === r.id) expect(event.reason).toBe('retracted');
    else expect(event).not.toHaveProperty('reason');
  }
  expect(JSON.stringify(recent)).not.toContain('Private record body');
  expect((f.control as any).memoryRecent(user, f.project.id, 1).items).toEqual(
    recent.items.slice(0, 1),
  );
  expect(recent.items.every((e: any, i: number) => !i || recent.items[i - 1].at >= e.at)).toBe(
    true,
  );
});

it('restores an entry stored with a board task scope as a project draft that can be confirmed', async () => {
  const f = await catalogFixture();
  const saved = f.save('scoped', 'Kept from an older version');
  const scoped = f.store.update<any>(
    'memory_records',
    { ...saved, task: { lead_session_id: 'lead', id: 'task', generation: 1 } },
    saved.revision,
  );
  const restored = f.call<any>('memory.restore', { memory_id: scoped.id }, scoped.revision);
  expect(restored).not.toHaveProperty('task');
  const committed = f.call<any>('memory.commit', { memory_id: restored.id }, restored.revision);
  expect(committed).toMatchObject({ state: 'active', key: 'scoped' });
  expect(f.directory().records.map((r: MemorySummary) => r.id)).toEqual([committed.id]);
});

it('reads the directory and graph unchanged when an older client sends task or plan filters', async () => {
  const f = await catalogFixture();
  const note = f.save('note', 'Project-wide');
  f.save('other', 'Second');
  const retired = {
    task_id: 'task',
    lead_session_id: 'lead',
    project_only: true,
    origin: 'plan',
    milestone_id: 'milestone',
  };
  const page = f.directory({ ...retired, limit: 1 });
  // A retired filter that changes between pages does not invalidate the cursor.
  const next = f.directory({ limit: 1, cursor: page.next_cursor });
  expect(new Set([...page.records, ...next.records].map((r: MemorySummary) => r.id)).size).toBe(2);
  expect(f.directory(retired).records.map((r: MemorySummary) => r.id)).toContain(note.id);
  expect(f.directory(retired).facets).toEqual({ tags: [] });
  expect(
    f.control.memoryGraph(user, { project_id: f.project.id, ...retired }).nodes.map((n) => n.id),
  ).toContain(note.id);
});
