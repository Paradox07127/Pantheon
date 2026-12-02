import type { DatabaseSync } from 'node:sqlite';

const sourcePaths: Record<string, string[]> = {
  deliveries: [],
  delivery_handoffs: [
    'expected_head',
    'expected_target',
    'review_id',
    'session_id',
    'requested_at',
    'reply_at',
    'recalled_at',
    'reply',
  ],
  delivery_dispatches: [
    'base_sha',
    'head_sha',
    'observed_target_sha',
    'review_id',
    'watch_id',
    'requested_at',
    'finished_at',
  ],
  delivery_watches: [
    'armed_source_sha',
    'armed_target_sha',
    'observed_head_sha',
    'observed_target_sha',
    'observed_base_sha',
    'dispatch_id',
    'review_id',
    'handoff_id',
    'session_id',
    'armed_at',
    'finished_at',
  ],
  reviews: [
    'range.from_sha',
    'range.to_sha',
    'started_at',
    'ended_at',
    'incomplete',
    'workflow_strategy.adoption_id',
    'workflow_strategy.evidence_id',
  ],
  landings: [
    'delivery_review_id',
    'source_head_sha',
    'delivery_target_sha',
    'queued_at',
    'started_at',
    'finished_at',
    'to_sha',
  ],
};
function factJson(table: string, alias: string) {
  const d = alias + '.data';
  const cols = sourcePaths[table]!.map((p) => `'${p.split('.').at(-1)}',${d}->>'$.${p}'`);
  if (table === 'reviews')
    cols.push(
      `'runtimes',json(${d}->'$.runtimes'),'replacements',json((SELECT json_group_array(json_object('runtime',value->>'$.runtime')) FROM json_each(${d},'$.replacements'))),'verdicts',json((SELECT json_group_array(json_object('runtime',value->>'$.runtime','verdict',value->>'$.verdict')) FROM json_each(${d},'$.verdicts'))),'findings',json((SELECT json_group_array(json_object('blocking',1,'status','open')) FROM (SELECT 1 FROM json_each(${d},'$.findings') WHERE value->>'$.blocking'=1 AND value->>'$.status' IN ('open','stale') AND value->'$.resolution' IS NULL LIMIT 1)))`,
    );
  return `json_object('id',${alias}.id,'revision',${alias}.revision,'state',${d}->>'$.state','reason',${d}->>'$.reason','contract_version',coalesce(${d}->>'$.delivery_contract_version',${d}->>'$.contract_version',0)${cols.length ? ',' + cols.join(',') : ''})`;
}
export function createDeliveryInbox(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE delivery_coordinators(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,data TEXT NOT NULL CHECK(json_valid(data))) STRICT;
    CREATE TABLE delivery_inbox_decisions(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,data TEXT NOT NULL CHECK(json_valid(data))) STRICT;
    CREATE UNIQUE INDEX delivery_decision_seq ON delivery_inbox_decisions(data->>'$.seq');
    CREATE INDEX delivery_decision_project ON delivery_inbox_decisions(data->>'$.project_id', data->>'$.status', data->>'$.seq');
    CREATE INDEX delivery_decision_work ON delivery_inbox_decisions(data->>'$.delivery_id',data->>'$.status');
    CREATE TABLE delivery_inbox_reads(decision_id TEXT PRIMARY KEY,at INTEGER NOT NULL) STRICT;
    CREATE TABLE delivery_inbox_refresh(delivery_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,generation INTEGER NOT NULL,observed_generation INTEGER NOT NULL DEFAULT 0,next_check INTEGER NOT NULL) STRICT;
    CREATE INDEX delivery_inbox_due ON delivery_inbox_refresh(next_check);
    CREATE TABLE delivery_inbox_facts(seq INTEGER PRIMARY KEY,project_id TEXT NOT NULL,delivery_id TEXT NOT NULL,source_table TEXT NOT NULL,source TEXT NOT NULL,delivery TEXT NOT NULL) STRICT;
    CREATE INDEX delivery_inbox_pending_work ON delivery_inbox_facts(delivery_id,seq);
  `);
  for (const table of Object.keys(sourcePaths)) {
    const deliveryId = table === 'deliveries' ? 'NEW.id' : "NEW.data->>'$.delivery_id'";
    const projectId = "NEW.data->>'$.project_id'";
    const accepted = "d.data->>'$.contract.accepted.at'";
    const summary = `json_object('id',d.id,'revision',d.revision,'project_id',${projectId},'root',d.data->>'$.root','title',d.data->>'$.title','branch',d.data->>'$.branch','target_branch',d.data->>'$.target_branch','writer',d.data->>'$.writer','reviewer',d.data->>'$.reviewer','contract_version',coalesce(d.data->>'$.contract.version',0),'contract_accepted_at',${accepted},'created_at',d.data->>'$.created_at')`;
    if (table !== 'deliveries')
      db.exec(
        `CREATE VIEW delivery_inbox_source_${table} AS SELECT s.id,${factJson(table, 's')} AS source FROM ${table} s`,
      );
    const fact =
      table === 'deliveries'
        ? ''
        : `INSERT INTO delivery_inbox_facts(project_id,delivery_id,source_table,source,delivery) SELECT ${projectId},d.id,'${table}',${factJson(table, 'NEW')},${summary} FROM deliveries d WHERE d.id=${deliveryId} AND d.data->>'$.project_id'=${projectId};`;
    for (const event of ['INSERT', 'UPDATE']) {
      db.exec(`CREATE TRIGGER delivery_inbox_${table}_${event.toLowerCase()} AFTER ${event} ON ${table}
      WHEN ${deliveryId} IS NOT NULL AND EXISTS(SELECT 1 FROM delivery_coordinators c WHERE c.id=${projectId} AND (json_type(c.data,'$.delivery_ids')='null' OR EXISTS(SELECT 1 FROM json_each(c.data,'$.delivery_ids') WHERE value=${deliveryId})))
      BEGIN ${fact}
        INSERT INTO delivery_inbox_refresh(delivery_id,project_id,generation,next_check) VALUES(${deliveryId},${projectId},1,0) ON CONFLICT(delivery_id) DO UPDATE SET generation=generation+1,next_check=0;
      END;`);
    }
  }
}
