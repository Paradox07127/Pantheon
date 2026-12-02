import { expect, it, vi } from 'vitest';
import path from 'node:path';
import { id, type SessionTurn, type WorkflowPolicy } from '@pantheon/domain';
import { Store, migrations } from '@pantheon/store';
import type { ControlContext } from '../../packages/control/dist/context.js';
import { turnInputTokens } from '../../packages/control/dist/turn-usage.js';
import {
  projectBudgetBlock,
  projectBudgetUse,
} from '../../packages/control/dist/workflow-policy.js';
import { settle, user } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

function spend(f: Fixture, sessionId: string, inputTokens: number) {
  const turn = f.turns(sessionId).at(-1)!;
  f.store.update<SessionTurn>(
    'session_turns',
    { ...turn, usage: { input_tokens: inputTokens, output_tokens: 0 } },
    turn.revision,
  );
}

/** Two sessions with one completed turn each: the first spent 100 input tokens, the later one 40. */
async function twoSessions() {
  const f = await workbenchFixture();
  let skew = 0;
  vi.spyOn(f.store, 'now').mockImplementation(() => Date.now() + skew);
  const ctx = (f.control as unknown as { ctx: ControlContext }).ctx;
  const first = await f.create('Rename the answer file');
  await settle(f, first);
  spend(f, first.id, 100);
  skew += 1000;
  const second = await f.create('Explain the rename');
  await settle(f, second);
  spend(f, second.id, 40);
  return { f, ctx, first, second };
}

const total = (rows: { input_tokens: number }[]) =>
  rows.reduce((sum, row) => sum + row.input_tokens, 0);

it('counts only the named sessions when session_ids is given', async () => {
  const { f, ctx, first, second } = await twoSessions();
  const query = { project_id: f.project.id, since: 0 };
  expect(total(turnInputTokens(ctx, query))).toBe(140);
  expect(total(turnInputTokens(ctx, { ...query, session_ids: [first.id] }))).toBe(100);
  expect(total(turnInputTokens(ctx, { ...query, session_ids: [second.id] }))).toBe(40);
});

it('leaves out a turn that ended at or after until', async () => {
  const { f, ctx } = await twoSessions();
  const query = { project_id: f.project.id, since: 0 };
  const [early, late] = turnInputTokens(ctx, query);
  expect(late!.ended_at).toBeGreaterThan(early!.ended_at);
  expect(total(turnInputTokens(ctx, { ...query, until: late!.ended_at }))).toBe(100);
});

function finished(store: Store, projectId: string, tokens?: number) {
  const turn = store.insert<SessionTurn>('session_turns', {
    id: id(),
    revision: 1,
    project_id: projectId,
    session_id: id(),
    input: 'Budget fixture',
    kind: 'send',
    state: 'completed',
    delivery: 'delivered',
    ...(tokens === undefined ? {} : { usage: { input_tokens: tokens, output_tokens: 0 } }),
  });
  const terminal = store.event('turn.completed', turn, projectId, {});
  return { turn, terminal };
}

it('uses commit order for same-millisecond budget changes and retains late usage across pruning and reopen', async () => {
  const f = await workbenchFixture();
  vi.spyOn(f.store, 'now').mockReturnValue(700);
  const project_id = f.project.id;
  const setting = (input_tokens: number | null, revision?: number) =>
    f.call<WorkflowPolicy>(
      'workflow.policy.set',
      {
        project_id,
        project_budget: input_tokens === null ? null : { input_tokens },
      },
      revision,
    );
  const before = finished(f.store, project_id, 100);
  const enabled = setting(2);
  const after = finished(f.store, project_id);
  expect(enabled.project_budget?.since_sequence).toBeGreaterThanOrEqual(before.terminal.sequence);
  expect(after.terminal.sequence).toBeGreaterThan(enabled.project_budget!.since_sequence!);
  f.store.event('turn.completed', after.turn, project_id, {});
  f.store.pruneEvents(f.store.cursor() + 1);
  f.store.update<SessionTurn>(
    'session_turns',
    {
      ...after.turn,
      usage: { input_tokens: 2, output_tokens: 0 },
    },
    after.turn.revision,
  );
  const reopened = new Store(f.store.file, () => 700);
  try {
    const ctx = { ...f.control['ctx'], store: reopened };
    expect(projectBudgetUse(ctx, project_id)).toEqual({
      input_tokens: 2,
      used_input_tokens: 2,
      reached_at: 700,
    });
    expect(projectBudgetBlock(ctx, project_id)).toBe('project_budget_exhausted');
    const saved = reopened.db
      .prepare('SELECT terminal_sequence FROM project_turn_usage WHERE turn_id=?')
      .get(after.turn.id);
    expect(saved?.terminal_sequence).toBe(after.terminal.sequence);
  } finally {
    reopened.close();
  }
  const raised = setting(20, enabled.revision);
  expect(raised.project_budget?.since_sequence).toBe(enabled.project_budget!.since_sequence);
  expect(projectBudgetUse(f.control['ctx'], project_id)?.used_input_tokens).toBe(2);
  const cleared = setting(null, raised.revision);
  const restarted = setting(1, cleared.revision);
  expect(restarted.project_budget?.since_sequence).toBeGreaterThan(after.terminal.sequence);
  expect(projectBudgetUse(f.control['ctx'], project_id)?.used_input_tokens).toBe(0);
  expect(f.control.needsYou(user, project_id).items).toHaveLength(0);
});

it.each([false, true])(
  'migrates older budgets with explicit incomplete coverage after pruning (%s)',
  async (pruned) => {
    const f = await workbenchFixture();
    const projectId = f.project.id;
    const oldPath = path.join(f.root, 'usage-v22.sqlite');
    const old = new Store(oldPath, () => 800, {
      migrations: migrations.filter((row) => row.version <= 22),
    });
    finished(old, projectId, 100);
    const policy = old.insert<WorkflowPolicy>('workflow_policies', {
      id: projectId,
      revision: 1,
      project_id: projectId,
      policy_version: 1,
      project_budget: { input_tokens: 30, since: 800 },
    });
    const activation = old.event('workflow.policy_changed', policy, projectId, {
      param: 'project_budget',
      to: policy.project_budget,
    });
    if (pruned) old.pruneEvents(old.cursor() + 1);
    finished(old, projectId, 5);
    old.close();
    const current = new Store(oldPath);
    try {
      const migrated = current.must<WorkflowPolicy>('workflow_policies', projectId).project_budget;
      const ctx = { ...f.control['ctx'], store: current };
      expect(migrated?.since_sequence).toBe(pruned ? undefined : activation.sequence);
      expect(migrated?.history_incomplete).toBe(pruned ? true : undefined);
      expect(projectBudgetBlock(ctx, projectId)).toBe(
        pruned ? 'project_budget_history_incomplete' : undefined,
      );
      expect(projectBudgetUse(ctx, projectId)?.used_input_tokens).toBe(pruned ? 0 : 5);
    } finally {
      current.close();
    }
  },
);
