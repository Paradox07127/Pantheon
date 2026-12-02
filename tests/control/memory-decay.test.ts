import { expect, it, vi } from 'vitest';
import type { MemoryRecord, Principal, Session } from '@pantheon/domain';
import { workbenchFixture } from './workbench-fixture.js';
import { user } from '../helpers.js';

const DAY = 24 * 60 * 60 * 1000;

async function setup() {
  const f = await workbenchFixture();
  // A project setup session carries the planner credential, whose tools include memory.
  const s = await f.call<Promise<Session>>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    input: 'Set up the project',
    purpose: 'project_setup',
  });
  const start = f.store.now();
  let now = start;
  vi.spyOn(f.store, 'now').mockImplementation(() => now);
  const day = (n: number) => (now = start + n * DAY);
  const agent: Principal = {
    id: 'agent',
    role: 'planner',
    session_id: s.id,
    project_id: f.project.id,
    expires_at: start + 1000 * DAY,
  };
  const propose = (
    key: string,
    kind: 'note' | 'decision',
    principal: Principal = agent,
    tags?: string[],
  ) =>
    f.call<MemoryRecord>(
      'memory.propose',
      {
        project_id: f.project.id,
        key,
        kind,
        text: `${key} text`,
        ...(tags && { tags }),
        based_on: f.call<{ signature: string }>(
          'memory.context',
          { project_id: f.project.id },
          null,
          principal,
        ).signature,
      },
      null,
      principal,
    );
  const current = () =>
    f
      .call<{ items: MemoryRecord[] }>('memory.context', { project_id: f.project.id })
      .items.map((r) => r.id);
  const stored = (id: string) => f.store.must<MemoryRecord>('memory_records', id);
  return { f, day, propose, current, stored };
}

it('archives an agent note nobody read for 90 days as expired and keeps it searchable', async () => {
  const { f, day, propose, current, stored } = await setup();
  const note = propose('build-cache', 'note');
  expect(current()).toEqual([note.id]);
  day(91);
  expect(current()).toEqual([]);
  expect(f.control.memoryRead(user, f.project.id, { state: 'archived' }).records[0]).toMatchObject({
    id: note.id,
    reason: 'expired',
  });
  await f.control.tick();
  expect(stored(note.id)).toMatchObject({ state: 'archived', reason: 'expired' });
  expect(
    f
      .call<{ items: MemoryRecord[] }>('memory.search', {
        project_id: f.project.id,
        q: 'build-cache',
        state: 'archived',
      })
      .items.map((r) => r.id),
  ).toEqual([note.id]);
});
