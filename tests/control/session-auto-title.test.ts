import { expect, it } from 'vitest';
import { ClaudeAdapter, CodexAdapter } from '@pantheon/adapters';
import type { AgentEvent, Session, SessionSpec } from '@pantheon/domain';
import type { ControlContext } from '../../packages/control/dist/context.js';
import { awaitWorkspaceReady, eventually } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

/** A workbench fixture whose fixture adapter stands in for the named runtime. */
async function runtimeFixture(runtime: 'claude' | 'codex') {
  const f = await workbenchFixture();
  f.control.adapters.delete(f.adapter.name);
  f.adapter.name = runtime;
  const real = runtime === 'claude' ? new ClaudeAdapter() : new CodexAdapter();
  Object.assign(f.adapter, { generatesTitles: real.generatesTitles });
  f.control.adapters.set(runtime, f.adapter);
  const ctx = (f.control as unknown as { ctx: ControlContext }).ctx;
  return { ...f, ctx };
}

const generated = (title: string, key = 'title'): AgentEvent => ({
  key,
  provider_sequence: 1,
  kind: 'title.generated',
  title,
});

const renames = (f: Awaited<ReturnType<typeof runtimeFixture>>) =>
  f.store.kindEvents(f.project.id, ['session.renamed']).map((event) => event.payload);

it('lets the runtime name a new conversation and shows the title it generated', async () => {
  const f = await runtimeFixture('claude');
  const session = await f.create('Fix the importer\nIt drops the last row');
  expect(session.title).toBe('Fix the importer');
  await awaitWorkspaceReady(f.control, session.workspace_id!);
  await eventually(
    () => f.turns(session.id)[0]!.state === 'completed',
    () => f.control.tick(),
  );
  const [spec, sink] = f.start.mock.calls[0]! as [SessionSpec, (event: AgentEvent) => void];
  expect(spec.auto_title).toBe(true);
  expect(spec.native_title).toBeUndefined();
  sink(generated('  Importer drops\nthe last row  '));
  const named = f.store.must<Session>('sessions', session.id);
  expect(named.title).toBe('Importer drops the last row');
  expect(named).not.toHaveProperty('title_source');
  expect(f.list()[0]!.title).toBe('Importer drops the last row');
  expect(renames(f)).toEqual([{ title: 'Importer drops the last row', source: 'auto' }]);
});
