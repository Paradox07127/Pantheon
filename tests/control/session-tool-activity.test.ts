import { expect, it, vi } from 'vitest';
import type { Principal } from '@pantheon/domain';
import { agentEvent } from '../../packages/control/dist/agent.js';
import type { ControlContext } from '../../packages/control/dist/context.js';
import { user } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

it('buckets the tool calls the adapter reported for the session in the last hour', async () => {
  const f = await workbenchFixture();
  const ctx = (f.control as unknown as { ctx: ControlContext }).ctx;
  const base = 1_700_000_000_000;
  let clock = base;
  vi.spyOn(f.store, 'now').mockImplementation(() => clock);

  const session = await f.create('Task 1');
  const turn = f.turns(session.id)[0]!;
  const otherSession = await f.create('Task 2');
  let sequence = 0;
  const completed = (sessionId: string, minutesAgo: number) => {
    clock = base - minutesAgo * 60 * 1000;
    sequence++;
    agentEvent(ctx, sessionId, {
      key: `tool-completed-${sequence}`,
      provider_sequence: sequence,
      turn_id: turn.id,
      kind: 'tool.completed',
      tool_call_id: `tool-${sequence}`,
      ok: true,
    });
  };

  completed(session.id, 61);
  completed(session.id, 7);
  completed(session.id, 7);
  completed(session.id, 2);
  completed(otherSession.id, 2);

  clock = base;
  const activity = f.control.sessionToolActivity(user, session.id);
  expect(activity).toEqual({
    bucket_ms: 300000,
    from: new Date(base - 12 * 300_000).toISOString(),
    tools_completed: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 1],
  });

  const otherActivity = f.control.sessionToolActivity(user, otherSession.id);
  expect(otherActivity).toEqual({
    bucket_ms: 300000,
    from: new Date(base - 12 * 300_000).toISOString(),
    tools_completed: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
  });
});

it('refuses a principal of another project', async () => {
  const f = await workbenchFixture();
  const session = await f.create('Task 1');
  const foreign: Principal = {
    id: 'session:foreign',
    role: 'planner',
    session_id: 'foreign',
    project_id: 'other-project',
    expires_at: f.store.now() + 60000,
  };
  expect(() => f.control.sessionToolActivity(foreign, session.id)).toThrow(
    expect.objectContaining({ code: 'permission_denied' }),
  );
});
