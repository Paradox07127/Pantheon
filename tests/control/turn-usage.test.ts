import { expect, it, vi } from 'vitest';
import { id, type SessionTurn, type WorkflowPolicy } from '@pantheon/domain';
import { Store } from '@pantheon/store';
import {
  projectBudgetBlock,
  projectBudgetUse,
} from '../../packages/control/dist/workflow-policy.js';
import { user } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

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
