import { afterEach, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { TraceIndex } from '@pantheon/control';
import type { Entity, Session, SessionTurn } from '@pantheon/domain';
import { fixture, user } from '../helpers.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  let now = 1000;
  const f = await fixture({ now: () => now });
  cleanups.push(() => f.close());
  const record = (at: number, kind: string, owner: Entity, payload: unknown, cause = '') => {
    now = at;
    return f.store.event(kind, owner, f.project.id, payload, cause);
  };
  const session = (id: string, extra: Partial<Session> = {}) => {
    const row = f.store.insert<Session>('sessions', {
      id,
      revision: 1,
      project_id: f.project.id,
      runtime: 'fixture',
      state: 'open',
      turn_count: 0,
      ...extra,
    });
    record(1000, 'session.opened', row, row);
    return row;
  };
  const turn = (owner: Session, id = `${owner.id}-turn`, extra: Partial<SessionTurn> = {}) => {
    const row = f.store.insert<SessionTurn>('session_turns', {
      id,
      revision: 1,
      project_id: f.project.id,
      session_id: owner.id,
      input: 'Review the changes',
      kind: 'send',
      delivery: 'pending',
      state: 'running',
      ...extra,
    });
    record(1100, 'turn.queued', row, row);
    record(1200, 'turn.running', row, {});
    return row;
  };
  const tool = (
    owner: Session,
    turnId: string,
    id: string,
    name: string,
    input: unknown,
    at = 2000,
  ) => record(at, 'agent.tool.started', owner, { turn_id: turnId, tool_call_id: id, name, input });
  return { ...f, record, session, turn, tool };
}

it('replays only the selected edit input without a worktree', async () => {
  const f = await setup(),
    owner = f.session('writer'),
    turn = f.turn(owner);
  f.tool(owner, turn.id, 'first-edit', 'Edit', {
    file_path: 'src/main.ts',
    old_string: 'before\n',
    new_string: 'after\n',
  });
  f.tool(
    owner,
    turn.id,
    'later-edit',
    'Edit',
    { file_path: 'src/main.ts', old_string: 'after\n', new_string: 'later\n' },
    3000,
  );
  expect(await f.control.sessionStepDiff(user, owner.id, turn.id, 'first-edit')).toEqual({
    session_id: owner.id,
    turn_id: turn.id,
    span_id: 'first-edit',
    files: [
      {
        path: 'src/main.ts',
        patch:
          'diff --git a/src/main.ts b/src/main.ts\n--- a/src/main.ts\n+++ b/src/main.ts\n@@ -1,1 +1,1 @@\n-before\n+after\n',
        truncated: false,
      },
    ],
  });
  await expect(
    f.control.sessionStepDiff(user, owner.id, 'other-turn', 'first-edit'),
  ).rejects.toThrow();
  await expect(
    f.control.sessionStepDiff(
      { ...user, role: 'writer', project_id: 'other' },
      owner.id,
      turn.id,
      'first-edit',
    ),
  ).rejects.toThrow();
});

it('reads full native edit inputs and subagent spans, named by their task, from the trace cache', async () => {
  const f = await setup(),
    home = path.join(f.root, 'claude');
  const nativeId = 'aa24c772-a37b-478a-b12c-80cf63471cd1';
  const directory = path.join(home, 'projects', 'project');
  mkdirSync(directory, { recursive: true });
  const rows = [
    {
      type: 'user',
      sessionId: nativeId,
      cwd: f.projectRoot,
      timestamp: new Date(1200).toISOString(),
      message: { content: 'Edit the file' },
    },
    {
      type: 'assistant',
      timestamp: new Date(2000).toISOString(),
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'edit',
            name: 'Edit',
            input: { file_path: 'main.ts', old_string: 'before\n', new_string: 'after\n' },
          },
          {
            type: 'tool_use',
            id: 'agent',
            name: 'Agent',
            input: { description: 'Review exports' },
          },
        ],
      },
    },
    {
      type: 'user',
      timestamp: new Date(2500).toISOString(),
      message: { content: [{ type: 'tool_result', tool_use_id: 'agent', content: 'Reviewed' }] },
    },
  ];
  writeFileSync(
    path.join(directory, `${nativeId}.jsonl`),
    rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
  );
  const trace = new TraceIndex({
    file: path.join(f.root, 'trace.sqlite'),
    claudeHomes: [home],
    codexHomes: [],
  });
  cleanups.push(() => trace.close());
  const { Control } = await import('@pantheon/control');
  const control = new Control(f.store, f.files, [], undefined, { trace });
  cleanups.push(() => control.shutdown());
  const owner = f.session('writer', { runtime: 'claude', native_id: nativeId }),
    turn = f.turn(owner);
  f.tool(owner, turn.id, 'edit', 'Edit', {
    file_path: 'main.ts',
    old_string: 'partial',
    new_string: 'partial',
    truncated: true,
  });
  await trace.scan(
    [
      {
        id: f.project.id,
        roots: [f.projectRoot],
        workspaces: [],
        sessions: [{ session_id: owner.id, runtime: 'claude', native_id: nativeId }],
      },
    ],
    60000,
  );
  const scan = vi.spyOn(trace, 'scan').mockRejectedValue(new Error('Replay must use the cache'));
  expect(
    (await control.sessionStepDiff(user, owner.id, turn.id, 'edit')).files[0]!.patch,
  ).toContain('-before\n+after');
  scan.mockRestore();
  expect((await control.projectCollab(user, f.project.id, 2000, 2000)).subagents).toEqual([
    {
      session_id: owner.id,
      span_id: 'agent',
      name: 'Review exports',
      start: 2000,
      duration_ms: 500,
      status: 'ok',
    },
  ]);
});
