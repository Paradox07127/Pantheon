import type { DatabaseSync } from 'node:sqlite';

export function createProjectTurnUsage(db: DatabaseSync) {
  db.exec(`
      CREATE TABLE project_turn_usage (
        turn_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        terminal_sequence INTEGER NOT NULL,
        ended_at INTEGER NOT NULL,
        input_tokens INTEGER
      ) STRICT;
      CREATE INDEX project_turn_usage_sequence ON project_turn_usage(project_id,terminal_sequence);
      CREATE INDEX project_turn_usage_ended ON project_turn_usage(project_id,ended_at);

      INSERT INTO project_turn_usage
      SELECT t.id, e.project_id, t.data->>'$.session_id', e.sequence, e.created_at,
        CASE WHEN coalesce(t.data->>'$.usage.tokens_unreported',0)=0
          AND typeof(t.data->>'$.usage.input_tokens')='integer'
          AND t.data->>'$.usage.input_tokens'>=0 THEN t.data->>'$.usage.input_tokens' END
      FROM (
        SELECT aggregate_id, project_id, min(sequence) AS first
        FROM events WHERE kind IN ('turn.completed','turn.failed','turn.cancelled')
        GROUP BY aggregate_id,project_id
      ) AS terminal
      JOIN events AS e ON e.sequence=terminal.first
      JOIN session_turns AS t ON t.id=terminal.aggregate_id
        AND t.data->>'$.project_id'=terminal.project_id;

      CREATE TRIGGER project_turn_usage_terminal AFTER INSERT ON events
      WHEN new.kind IN ('turn.completed','turn.failed','turn.cancelled')
      BEGIN
        INSERT INTO project_turn_usage
        SELECT t.id, new.project_id, t.data->>'$.session_id', new.sequence, new.created_at,
          CASE WHEN coalesce(t.data->>'$.usage.tokens_unreported',0)=0
            AND typeof(t.data->>'$.usage.input_tokens')='integer'
            AND t.data->>'$.usage.input_tokens'>=0 THEN t.data->>'$.usage.input_tokens' END
        FROM session_turns AS t WHERE t.id=new.aggregate_id AND t.data->>'$.project_id'=new.project_id
        ON CONFLICT(turn_id) DO NOTHING;
      END;

      CREATE TRIGGER project_turn_usage_reported AFTER UPDATE OF data ON session_turns
      WHEN coalesce(new.data->>'$.usage.tokens_unreported',0)=0
        AND typeof(new.data->>'$.usage.input_tokens')='integer'
        AND new.data->>'$.usage.input_tokens'>=0
      BEGIN
        UPDATE project_turn_usage SET input_tokens=new.data->>'$.usage.input_tokens'
        WHERE turn_id=new.id AND project_id=new.data->>'$.project_id'
          AND input_tokens IS NOT new.data->>'$.usage.input_tokens';
      END;

      CREATE TEMP TABLE budget_cutoffs AS
        SELECT w.id, max(e.sequence) AS sequence
        FROM workflow_policies AS w
        JOIN events AS e ON e.project_id=w.id AND e.aggregate_id=w.id
          AND e.kind='workflow.policy_changed'
        WHERE json_type(w.data,'$.project_budget')='object'
          AND e.payload->>'$.param'='project_budget'
          AND e.payload->>'$.from' IS NULL
          AND e.payload->>'$.to.since'=w.data->>'$.project_budget.since'
        GROUP BY w.id;
      UPDATE workflow_policies AS w
        SET data=json_set(data,'$.project_budget.since_sequence',
          (SELECT sequence FROM budget_cutoffs WHERE id=w.id))
        WHERE id IN (SELECT id FROM budget_cutoffs);
      UPDATE workflow_policies
        SET data=json_set(data,'$.project_budget.history_incomplete',json('true'))
        WHERE json_type(data,'$.project_budget')='object'
          AND data->>'$.project_budget.since_sequence' IS NULL
          AND (SELECT horizon FROM event_retention WHERE id=1)>1;
      DROP TABLE budget_cutoffs;
    `);
}
