import { expect, it } from 'vitest';
import type { Principal, Session, Visual } from '@pantheon/domain';
import { command, type CommandType } from '@pantheon/protocol';
import { workbenchFixture } from './workbench-fixture.js';
import { user } from '../helpers.js';
import type { ControlContext } from '../../packages/control/src/context.js';
import { conductorInstructions } from '../../packages/control/src/conductor.js';

async function drawings() {
  const f = await workbenchFixture();
  const call = <T = unknown>(type: string, input: Record<string, unknown>, actor = user): T =>
    f.control.execute(actor, command(actor.id, type as CommandType, input)) as T;
  // A project setup session carries the planner credential, whose tools include draw.
  const create = (input: string) =>
    call<Promise<Session>>('session.create', {
      project_id: f.project.id,
      runtime: f.adapter.name,
      input,
      purpose: 'project_setup',
    });
  const session = await create('Draw a chart');
  const principal: Principal = {
    id: `session:${session.id}`,
    role: 'planner',
    project_id: f.project.id,
    session_id: session.id,
    expires_at: f.store.now() + 60000,
  };
  const draw = (input: Record<string, unknown>, actor = principal) =>
    call<{ visual_id: string; revision: number }>(
      'visual.draw',
      { title: 'Chart', kind: 'mermaid', spec: { source: 'graph LR; a-->b' }, ...input },
      actor,
    );
  return { ...f, create, session, principal, call, draw };
}

it('lets a conductor session draw by default until the project turns drawing off', async () => {
  const f = await drawings();
  const conductor = await f.call<Promise<Session>>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    input: 'Plan the work',
    purpose: 'conductor',
  });
  const principal: Principal = {
    ...f.principal,
    id: `session:${conductor.id}`,
    role: 'conductor',
    session_id: conductor.id,
  };
  const ctx = (f.control as unknown as { ctx: ControlContext }).ctx;
  expect(f.draw({}, principal)).toMatchObject({ visual_id: expect.any(String) });
  expect(conductorInstructions(ctx, f.project.id)).toContain('draw:');
  expect(conductorInstructions(ctx, f.project.id)).not.toContain('memory_propose');
  expect(f.control.sessionPrincipal(principal).main_agent_tools).toEqual(['draw']);
  expect(f.control.workflowPolicy(user, f.project.id).main_agent_tools).toEqual(['draw']);
  f.call('workflow.policy.set', { project_id: f.project.id, main_agent_tools: [] });
  expect(() => f.draw({}, principal)).toThrow(
    expect.objectContaining({ code: 'permission_denied' }),
  );
  expect(conductorInstructions(ctx, f.project.id)).not.toContain('draw:');
  expect(f.control.sessionPrincipal(principal).main_agent_tools).toEqual([]);
});

it('pins, resizes, unpins and arranges exactly the pinned project set', async () => {
  const f = await drawings();
  const first = f.draw({});
  const second = f.draw({ pin: 'S' });
  const third = f.draw({});
  const list = () =>
    f.call<{ visuals: Visual[] }>('visual.list', { project_id: f.project.id, pinned: true })
      .visuals;
  f.call('visual.pin', { visual_id: first.visual_id, size: 'M' });
  f.call('visual.pin', { visual_id: second.visual_id, size: 'L' });
  expect(list().map((v) => [v.id, v.pin, v.revision])).toEqual([
    [second.visual_id, { size: 'L', position: 0 }, 1],
    [first.visual_id, { size: 'M', position: 1 }, 1],
  ]);
  for (const order of [
    [first.visual_id],
    [first.visual_id, first.visual_id],
    [first.visual_id, second.visual_id, third.visual_id],
  ])
    expect(() => f.call('visual.arrange', { project_id: f.project.id, order })).toThrow(
      /order.*pinned/,
    );
  f.call('visual.arrange', {
    project_id: f.project.id,
    order: [first.visual_id, second.visual_id],
  });
  expect(list().map((v) => [v.id, v.pin?.position])).toEqual([
    [first.visual_id, 0],
    [second.visual_id, 1],
  ]);
  f.call('visual.unpin', { visual_id: first.visual_id });
  expect(list().map((v) => v.id)).toEqual([second.visual_id]);
  expect(f.call<Visual>('visual.read', { visual_id: first.visual_id })).not.toHaveProperty('pin');
  expect(
    f
      .call<{ visuals: Visual[] }>('visual.list', { project_id: f.project.id, pinned: false })
      .visuals.map((v) => v.id),
  ).toEqual([third.visual_id, second.visual_id, first.visual_id]);
});

it('requires a session credential to draw and user authority for board commands', async () => {
  const f = await drawings();
  expect(() => f.draw({}, user)).toThrow(/session/i);
  const visual = f.draw({});
  for (const [type, input] of [
    ['visual.read', { visual_id: visual.visual_id }],
    ['visual.list', { project_id: f.project.id }],
    ['visual.pin', { visual_id: visual.visual_id, size: 'S' }],
    ['visual.unpin', { visual_id: visual.visual_id }],
    ['visual.arrange', { project_id: f.project.id, order: [] }],
  ] as const)
    expect(() => f.call(type, input, f.principal)).toThrow(/session role/);
});
