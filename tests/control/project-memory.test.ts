import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { MemoryRecord } from '@pantheon/domain';
import { workbenchFixture } from './workbench-fixture.js';
import { eventually } from '../helpers.js';
import {
  MEMORY_INSTRUCTIONS,
  MEMORY_READ_INSTRUCTIONS,
} from '../../packages/control/src/memory.js';

/** A project setup session, whose planner tools include memory and which project memory is delivered to. */
const withTools = (f: Awaited<ReturnType<typeof workbenchFixture>>) =>
  f.call<Promise<import('@pantheon/domain').Session>>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    input: 'Rename the answer file and explain why',
    purpose: 'project_setup',
  });

it('replaces decisions atomically, hides archived ids and dependent reports, and restores only as a proposal', async () => {
  const f = await workbenchFixture();
  const propose = (key: string, text: string, dependencies: string[] = []) =>
    f.call<any>('memory.propose', {
      project_id: f.project.id,
      key,
      text,
      kind: dependencies.length ? 'report' : 'decision',
      dependencies,
    });
  const commit = (r: any) => f.call<any>('memory.commit', { memory_id: r.id }, r.revision);
  const a = commit(propose('database', 'Use old-engine-unique'));
  const report = commit(propose('analysis', 'Analysis depends on the old engine', [a.id]));
  const b = commit(propose('database', 'Use SQLite'));
  expect(
    f.call<any>('memory.search', { project_id: f.project.id, q: 'old-engine-unique' }).items,
  ).toEqual([]);
  expect(() => f.call('memory.get', { memory_id: a.id })).toThrow();
  expect(() => f.call('memory.get', { memory_id: report.id })).toThrow();
  expect(f.call<any>('memory.get', { memory_id: b.id }).text).toBe('Use SQLite');
  const restored = f.call<any>(
    'memory.restore',
    { memory_id: a.id },
    f.store.must<any>('memory_records', a.id).revision,
  );
  expect(restored.state).toBe('draft');
  expect(
    f.call<any>('memory.context', { project_id: f.project.id }).items.map((x: any) => x.text),
  ).toEqual(['Use SQLite']);
});

it('delivers current scoped memory to the actual adapter on every send', async () => {
  const f = await workbenchFixture({ delay: 10 });
  const send = vi.spyOn(f.adapter, 'send');
  const draft = f.call<any>('memory.propose', {
    project_id: f.project.id,
    key: 'language',
    kind: 'decision',
    text: 'Use precise terminology',
  });
  f.call('memory.commit', { memory_id: draft.id }, draft.revision);
  const note = f.call<any>('memory.propose', {
    project_id: f.project.id,
    key: 'style',
    kind: 'note',
    text: 'Prefer short names',
  });
  f.call('memory.commit', { memory_id: note.id }, note.revision);
  const session = await withTools(f);
  await f.control.tick();
  await eventually(
    () => send.mock.calls.length > 0,
    () => f.control.tick(),
  );
  expect(JSON.stringify(send.mock.calls)).toContain('Use precise terminology');
  const marker = '[Pantheon current project memory]\n',
    input = send.mock.calls[0]![1].input as string,
    packet = JSON.parse(input.slice(input.indexOf(marker) + marker.length).split('\n\n')[0]!);
  // The system prompt carries the memory instructions; the packet only the entries.
  expect(packet).not.toHaveProperty('instructions');
  expect(packet.items.map((item: any) => item.text)).toEqual(['Use precise terminology']);
  expect(input).not.toContain(MEMORY_INSTRUCTIONS);
  const system = f.start.mock.calls.find(([spec]) => spec.platform_session_id === session.id)![0]
    .control_instructions!;
  expect(system.split(MEMORY_INSTRUCTIONS)).toHaveLength(2);
  await eventually(
    () => !!f.store.must<any>('sessions', session.id).memory_delivery?.delivered_signature,
  );
});

it('adds neither memory nor memory instructions to a session of a project without decisions', async () => {
  const f = await workbenchFixture({ delay: 10 });
  const send = vi.spyOn(f.adapter, 'send');
  const note = f.call<any>('memory.propose', {
    project_id: f.project.id,
    key: 'style',
    kind: 'note',
    text: 'Prefer short names',
  });
  f.call('memory.commit', { memory_id: note.id }, note.revision);
  const session = await withTools(f);
  await eventually(
    () => send.mock.calls.length > 0,
    () => f.control.tick(),
  );
  expect(JSON.stringify(send.mock.calls)).not.toContain('[Pantheon current project memory]');
  const system = f.start.mock.calls.find(([spec]) => spec.platform_session_id === session.id)![0]
    .control_instructions;
  expect(system ?? '').not.toContain(MEMORY_READ_INSTRUCTIONS);
  expect(f.store.kindEvents(f.project.id, ['memory.delivered'])).toEqual([]);
});

it('resends decisions only when they change, and says once when none are left', async () => {
  const f = await workbenchFixture({ delay: 10 });
  const send = vi.spyOn(f.adapter, 'send');
  const draft = f.call<any>('memory.propose', {
    project_id: f.project.id,
    key: 'language',
    kind: 'decision',
    text: 'Use precise terminology',
  });
  const decision = f.call<any>('memory.commit', { memory_id: draft.id }, draft.revision);
  const session = await withTools(f);
  const marker = '[Pantheon current project memory]\n';
  const turn = async (message: string) => {
    await eventually(
      () => f.store.must<any>('sessions', session.id).state === 'open',
      () => f.control.tick(),
    );
    const before = send.mock.calls.length;
    await f.call(
      'session.send',
      { session_id: session.id, input: message },
      f.store.must<any>('sessions', session.id).revision,
    );
    await eventually(
      () => send.mock.calls.length > before,
      () => f.control.tick(),
    );
    const input = send.mock.calls.at(-1)![1].input as string;
    return input.includes(marker)
      ? JSON.parse(input.slice(input.indexOf(marker) + marker.length).split('\n\n')[0]!)
      : undefined;
  };
  await eventually(
    () => send.mock.calls.length > 0,
    () => f.control.tick(),
  );
  const note = f.call<any>('memory.propose', {
    project_id: f.project.id,
    key: 'style',
    kind: 'note',
    text: 'Prefer short names',
  });
  f.call('memory.commit', { memory_id: note.id }, note.revision);
  expect(await turn('Second message')).toBeUndefined();
  f.call(
    'memory.archive',
    { memory_id: decision.id },
    f.store.must<any>('memory_records', decision.id).revision,
  );
  expect((await turn('Third message'))?.items).toEqual([]);
  expect(await turn('Fourth message')).toBeUndefined();
});

it('archives entries copied from instruction files and copies none from the project root', async () => {
  const f = await workbenchFixture();
  const text = '# Project rules\n';
  for (const name of ['CLAUDE.md', 'AGENTS.md']) writeFileSync(path.join(f.source, name), text);
  const copied = {
    id: 'copied-instructions',
    revision: 1,
    project_id: f.project.id,
    key: 'import:root0/CLAUDE.md',
    title: 'CLAUDE.md',
    tags: ['imported', 'instructions'],
    kind: 'note',
    state: 'active',
    authority: 'user',
    author: 'pantheon:import',
    body_hash: f.control['ctx'].files.put(Buffer.from(text)).hash,
    dependencies: [],
    based_on: '',
    created_at: f.store.now(),
    committed_at: f.store.now(),
  } satisfies MemoryRecord;
  f.store.insert('memory_records', copied);
  await f.control.tick();
  expect(f.store.list<MemoryRecord>('memory_records')).toEqual([
    expect.objectContaining({ id: copied.id, state: 'archived', reason: 'retracted' }),
  ]);
  const restored = f.call<any>(
    'memory.restore',
    { memory_id: copied.id },
    f.store.must<MemoryRecord>('memory_records', copied.id).revision,
  );
  const kept = f.call<any>('memory.commit', { memory_id: restored.id }, restored.revision);
  await f.control.tick();
  expect(f.store.must<MemoryRecord>('memory_records', kept.id).state).toBe('active');
});

it('rejects stale proposals and concurrent commits without overwriting the current choice', async () => {
  const f = await workbenchFixture();
  const propose = (text: string) =>
    f.call<any>('memory.propose', { project_id: f.project.id, key: 'db', kind: 'decision', text });
  const a = propose('first'),
    b = propose('second');
  f.call('memory.commit', { memory_id: a.id }, a.revision);
  expect(() => f.call('memory.commit', { memory_id: b.id }, b.revision)).toThrowError(
    expect.objectContaining({ code: 'revision_conflict' }),
  );
  expect(
    f.call<any>('memory.context', { project_id: f.project.id }).items.map((r: any) => r.text),
  ).toEqual(['first']);
});

it('makes an agent report current at once, keeps its decisions as drafts, and prevents cross-project or task reads', async () => {
  const f = await workbenchFixture();
  const s = await withTools(f);
  const p = {
    id: 'agent',
    role: 'planner' as const,
    session_id: s.id,
    project_id: f.project.id,
    expires_at: Date.now() + 60000,
  };
  const propose = (key: string, kind: string, text: string) =>
    f.call<any>(
      'memory.propose',
      {
        project_id: f.project.id,
        key,
        kind,
        text,
        based_on: f.call<any>('memory.context', { project_id: f.project.id }, null, p).signature,
      },
      null,
      p,
    );
  const report = propose('tests', 'report', 'All tests passed (an unverified claim)');
  expect(report).toMatchObject({ state: 'active', authority: 'agent_reported' });
  const decision = propose('db', 'decision', 'Use SQLite');
  expect(decision.state).toBe('draft');
  expect(
    f.call<any>('memory.context', { project_id: f.project.id }).items.map((i: any) => i.id),
  ).toEqual([report.id]);
  expect(() => f.call('memory.commit', { memory_id: decision.id }, decision.revision, p)).toThrow();
  expect(() => f.call('memory.history', { project_id: f.project.id }, null, p)).toThrow();
  expect(() => f.call('memory.context', { project_id: 'other-project' }, null, p)).toThrow();
});

it('rolls back an interrupted commit and reclaims an abandoned maintenance lease after restart', async () => {
  const f = await workbenchFixture();
  const r = f.call<any>('memory.propose', {
    project_id: f.project.id,
    key: 'db',
    kind: 'decision',
    text: 'durable choice',
  });
  const failpoint = vi.spyOn(f.control, 'failpoint').mockImplementation((name) => {
    if (name === 'before_transaction_commit') throw new Error('simulated crash');
  });
  expect(() => f.call('memory.commit', { memory_id: r.id }, r.revision)).toThrow('simulated crash');
  expect(f.store.must<any>('memory_records', r.id).state).toBe('draft');
  expect(f.store.list('memory_jobs')).toEqual([]);
  failpoint.mockRestore();
  f.call('memory.commit', { memory_id: r.id }, r.revision);
  const job = f.store.list<any>('memory_jobs')[0];
  f.store.update(
    'memory_jobs',
    { ...job, state: 'running', lease_until: Date.now() - 1 },
    job.revision,
  );
  await f.restart();
  await f.control.tick();
  const done = f.store.list<any>('memory_jobs').at(-1);
  expect(
    readFileSync(path.join(f.control['ctx'].files.directory, done.body_hash), 'utf8'),
  ).toContain('durable choice');
});
