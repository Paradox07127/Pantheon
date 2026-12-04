import { DatabaseSync, type StatementSync } from 'node:sqlite';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  writeFileSync,
  fsyncSync,
  renameSync,
  readFileSync,
  readdirSync,
  unlinkSync,
} from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  DomainError,
  id,
  type Entity,
  type Event,
  type Visual,
  type ProjectIntro,
} from '@pantheon/domain';

export const tables = [
  'device_observations',
  'projects',
  'sessions',
  'session_turns',
  'session_comments',
  'workspaces',
  'reviews',
  'approvals',
  'timers',
  'project_briefs',
  'milestones',
  'project_fact_versions',
  'project_boards',
  'project_baselines',
  'baseline_facts',
  'change_stories',
  'board_plans',
  'retrospectives',
  'workflow_policies',
  'workflow_step_runs',
  'visuals',
  'memory_records',
  'memory_states',
  'memory_jobs',
  'external_events',
  'themes',
  'user_styles',
  'agents',
  'agent_messages',
  'signal_issues',
  'seen_cursors',
  'personal_keys',
  'milestone_verifications',
  'project_goals',
  'environment_checks',
  'landings',
  'setting_change_proposals',
  'project_plans',
  'landing_records',
  'deliveries',
  'delivery_dispatches',
  'delivery_handoffs',
  'delivery_watches',
  'review_experiments',
  'review_strategy_mappings',
  'review_strategy_evidence',
  'review_strategy_adoptions',
  'delivery_coordinators',
  'delivery_coordinator_bindings',
  'delivery_coordinator_policies',
  'delivery_coordinator_batches',
  'delivery_inbox_decisions',
  'channel_messages',
] as const;
export type Table = (typeof tables)[number];
export interface Outbox {
  id: string;
  kind: string;
  payload: string;
  state: 'pending' | 'sent' | 'done';
}
function readRow<T extends Entity>(data: string): T {
  return JSON.parse(data) as T;
}
function frozen<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) frozen(item);
    Object.freeze(value);
  }
  return value;
}

const SCHEMA_VERSION = 23;
const inboxSourcePaths: Record<string, string[]> = {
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
  const cols = inboxSourcePaths[table]!.map((p) => `'${p.split('.').at(-1)}',${d}->>'$.${p}'`);
  if (table === 'reviews')
    cols.push(
      `'runtimes',json(${d}->'$.runtimes'),'replacements',json((SELECT json_group_array(json_object('runtime',value->>'$.runtime')) FROM json_each(${d},'$.replacements'))),'verdicts',json((SELECT json_group_array(json_object('runtime',value->>'$.runtime','verdict',value->>'$.verdict')) FROM json_each(${d},'$.verdicts'))),'findings',json((SELECT json_group_array(json_object('blocking',1,'status','open')) FROM (SELECT 1 FROM json_each(${d},'$.findings') WHERE value->>'$.blocking'=1 AND value->>'$.status' IN ('open','stale') AND value->'$.resolution' IS NULL LIMIT 1)))`,
    );
  return `json_object('id',${alias}.id,'revision',${alias}.revision,'state',${d}->>'$.state','reason',${d}->>'$.reason','contract_version',coalesce(${d}->>'$.delivery_contract_version',${d}->>'$.contract_version',0)${cols.length ? ',' + cols.join(',') : ''})`;
}
function addTables(db: DatabaseSync): void {
  const custom = new Set(['delivery_watches', 'delivery_coordinators', 'delivery_inbox_decisions']);
  for (const table of tables.filter((table) => !custom.has(table)))
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL CHECK(json_valid(data))) STRICT;`,
    );
  db.exec(
    "CREATE INDEX IF NOT EXISTS channel_messages_project ON channel_messages(data->>'$.project_id', data->>'$.created_at');",
  );
}
function createSchema(db: DatabaseSync): void {
  addTables(db);
  db.exec(`
        CREATE TABLE events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, aggregate_id TEXT NOT NULL, aggregate_revision INTEGER NOT NULL, project_id TEXT NOT NULL, causation_id TEXT NOT NULL, created_at INTEGER NOT NULL, payload TEXT NOT NULL) STRICT;
        CREATE INDEX events_project ON events(project_id,sequence);
        CREATE INDEX events_aggregate ON events(aggregate_id, sequence);
        CREATE INDEX events_project_kind ON events(project_id, kind, sequence);
        CREATE INDEX events_diagnostic_window ON events(project_id, kind, created_at, sequence);
        CREATE TABLE event_retention (id INTEGER PRIMARY KEY CHECK(id=1), horizon INTEGER NOT NULL) STRICT;
        CREATE TABLE inbox (source_key TEXT PRIMARY KEY, input_hash TEXT NOT NULL, receipt TEXT NOT NULL) STRICT;
        CREATE TABLE outbox (id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending') STRICT;
        CREATE TABLE project_intros (project_id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data))) STRICT;
        CREATE VIRTUAL TABLE memory_search USING fts5(id UNINDEXED, body, tokenize='unicode61');
        CREATE UNIQUE INDEX workspace_path ON workspaces(json_extract(data,'$.path'));
        CREATE INDEX session_runtime_reflection ON session_turns(data ->> '$.session_id')
          WHERE data ->> '$.origin'='reflection' AND data ->> '$.state'='running';
        CREATE INDEX reviews_project ON reviews(json_extract(data,'$.project_id'));
        CREATE INDEX retrospectives_project ON retrospectives(json_extract(data,'$.project_id'));
        CREATE INDEX workflow_step_project ON workflow_step_runs(json_extract(data,'$.project_id'));
        CREATE UNIQUE INDEX workflow_step_task ON workflow_step_runs(json_extract(data,'$.lead_session_id'), json_extract(data,'$.task_id'), json_extract(data,'$.generation'), json_extract(data,'$.slot'), CASE WHEN json_extract(data,'$.slot')='before_merge' THEN coalesce(json_extract(data,'$.session_id'), '') ELSE '' END, coalesce(json_extract(data,'$.parent_run_id'), ''), coalesce(json_extract(data,'$.iteration'), 0), json_extract(data,'$.step.id'));
        CREATE INDEX memory_project ON memory_records(json_extract(data,'$.project_id'));
        CREATE INDEX memory_jobs_project ON memory_jobs(json_extract(data,'$.project_id'));
        CREATE INDEX outbox_pending ON outbox(state) WHERE state='pending';
        CREATE UNIQUE INDEX signal_issue_fingerprint ON signal_issues(json_extract(data,'$.project_id'), json_extract(data,'$.source'), json_extract(data,'$.fingerprint'));
        CREATE INDEX milestone_verification_milestone ON milestone_verifications(json_extract(data,'$.milestone_id'));
        CREATE INDEX milestone_verification_project ON milestone_verifications(json_extract(data,'$.project_id'));
        CREATE INDEX project_goal_project ON project_goals(json_extract(data,'$.project_id'));
        CREATE INDEX board_plans_project ON board_plans(json_extract(data,'$.project_id'));
        CREATE INDEX session_turns_active ON session_turns(json_extract(data,'$.state')) WHERE json_extract(data,'$.state') IN ('queued','running');
        CREATE INDEX session_turns_project ON session_turns(data->>'$.project_id');
        CREATE INDEX environment_check_project ON environment_checks(json_extract(data,'$.project_id'));
        CREATE INDEX environment_check_baseline ON environment_checks(json_extract(data,'$.cause.baseline_id'));
        CREATE INDEX landing_project ON landings(json_extract(data,'$.project_id'));
        CREATE INDEX setting_change_proposal_project ON setting_change_proposals(json_extract(data,'$.project_id'));
        CREATE INDEX sessions_project ON sessions(data->>'$.project_id');
        CREATE INDEX events_agent_turn ON events(project_id, payload->>'$.turn_id', kind, sequence)
          WHERE kind GLOB 'agent.*' AND payload->>'$.turn_id' IS NOT NULL;
        CREATE INDEX events_session_role ON events(aggregate_id, kind)
          WHERE kind='session.opened' OR kind='session.main_agent_decided' OR kind='session.spawner_notified';
        CREATE TABLE project_plan_revisions (
          project_id TEXT NOT NULL, revision INTEGER NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)),
          PRIMARY KEY(project_id, revision)
        ) STRICT;
        CREATE INDEX landing_records_project_end ON landing_records(data->>'$.project_id', data->>'$.ended_at');
        CREATE TABLE landing_commits (
          project_id TEXT NOT NULL, sha TEXT NOT NULL, session_id TEXT, landing_id TEXT, ended_at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX landing_commits_project_sha ON landing_commits(project_id, sha);
        CREATE INDEX deliveries_project ON deliveries(data->>'$.project_id');
        CREATE INDEX reviews_delivery ON reviews(data->>'$.delivery_id') WHERE data->>'$.delivery_id' IS NOT NULL;
        CREATE INDEX landings_delivery ON landings(data->>'$.delivery_id') WHERE data->>'$.delivery_id' IS NOT NULL;
        CREATE INDEX session_turns_session ON session_turns(data->>'$.session_id');
        CREATE INDEX delivery_dispatches_project ON delivery_dispatches(data->>'$.project_id');
        CREATE INDEX delivery_dispatches_state ON delivery_dispatches(data->>'$.state');
        CREATE UNIQUE INDEX delivery_dispatches_active ON delivery_dispatches(data->>'$.delivery_id')
          WHERE data->>'$.state' IN ('queued','dispatched','acknowledged');
        CREATE INDEX review_experiments_project ON review_experiments(data->>'$.project_id');
        CREATE UNIQUE INDEX review_experiments_active ON review_experiments(data->>'$.project_id')
          WHERE data->>'$.stopped_at' IS NULL;
        CREATE TABLE delivery_contract_versions (
          delivery_id TEXT NOT NULL, version INTEGER NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)),
          PRIMARY KEY(delivery_id, version)
        ) STRICT;
        CREATE INDEX delivery_handoffs_delivery ON delivery_handoffs(data->>'$.delivery_id');
        CREATE UNIQUE INDEX delivery_handoffs_turn ON delivery_handoffs(data->>'$.turn_id') WHERE data->>'$.turn_id' IS NOT NULL;
        CREATE UNIQUE INDEX delivery_handoffs_pending ON delivery_handoffs(data->>'$.delivery_id')
          WHERE data->>'$.state' IN ('queued','assigned','sending','delivered','unknown');
        CREATE TABLE delivery_watches (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)), next_check_at INTEGER NOT NULL DEFAULT 0) STRICT;
        CREATE UNIQUE INDEX delivery_watches_armed ON delivery_watches(data->>'$.delivery_id') WHERE data->>'$.state'='armed';
        CREATE INDEX delivery_watches_delivery ON delivery_watches(data->>'$.delivery_id');
        CREATE INDEX delivery_watches_due ON delivery_watches(next_check_at) WHERE data->>'$.state'='armed';
        CREATE UNIQUE INDEX delivery_dispatches_watch ON delivery_dispatches(data->>'$.watch_id') WHERE data->>'$.watch_id' IS NOT NULL;
        CREATE TABLE delivery_attention_reads (
          project_id TEXT NOT NULL,
          attention_id TEXT NOT NULL,
          read_at INTEGER NOT NULL,
          PRIMARY KEY(project_id,attention_id)
        ) STRICT;
        CREATE INDEX delivery_dispatches_delivery ON delivery_dispatches(data->>'$.delivery_id');
        CREATE INDEX review_strategy_evidence_project ON review_strategy_evidence(data->>'$.project_id');
        CREATE UNIQUE INDEX review_strategy_evidence_attestation ON review_strategy_evidence(data->>'$.project_id',data->>'$.mapping_revision',data->>'$.attestation_hash',data->>'$.signer_hash');
        CREATE INDEX review_strategy_evidence_candidate ON review_strategy_evidence(data->>'$.project_id',data->>'$.mapping_revision',data->>'$.candidate_id',data->>'$.issued_at');
        CREATE INDEX review_strategy_adoptions_project ON review_strategy_adoptions(data->>'$.project_id');
        CREATE UNIQUE INDEX review_strategy_adoptions_active ON review_strategy_adoptions(data->>'$.project_id',data->>'$.root',data->>'$.runtime') WHERE data->>'$.status'='active';
        CREATE INDEX reviews_adoption ON reviews(data->>'$.workflow_strategy.adoption_id') WHERE data->>'$.workflow_strategy.adoption_id' IS NOT NULL;
        CREATE INDEX delivery_coordinator_batches_project ON delivery_coordinator_batches(data->>'$.project_id');
        CREATE UNIQUE INDEX delivery_coordinator_batches_turn ON delivery_coordinator_batches(data->>'$.turn_id');
        CREATE UNIQUE INDEX delivery_coordinator_batches_active ON delivery_coordinator_batches(data->>'$.coordinator_id',data->>'$.binding_generation')
          WHERE data->>'$.state' IN ('queued','sending','delivered','unknown');
        CREATE TABLE delivery_coordinator_batch_items (
          coordinator_id TEXT NOT NULL, binding_generation INTEGER NOT NULL,
          decision_id TEXT NOT NULL, batch_id TEXT NOT NULL,
          PRIMARY KEY(coordinator_id,binding_generation,decision_id)
        ) STRICT;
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
    `);
  for (const table of Object.keys(inboxSourcePaths))
    if (table !== 'deliveries')
      db.exec(
        `CREATE VIEW delivery_inbox_source_${table} AS SELECT s.id,${factJson(table, 's')} AS source FROM ${table} s`,
      );
}
function addInboxTriggers(db: DatabaseSync): void {
  for (const table of Object.keys(inboxSourcePaths)) {
    const deliveryId = table === 'deliveries' ? 'NEW.id' : "NEW.data->>'$.delivery_id'";
    const projectId = "NEW.data->>'$.project_id'";
    const accepted = "d.data->>'$.contract.accepted.at'";
    const summary = `json_object('id',d.id,'revision',d.revision,'project_id',${projectId},'root',d.data->>'$.root','title',d.data->>'$.title','branch',d.data->>'$.branch','target_branch',d.data->>'$.target_branch','writer',d.data->>'$.writer','reviewer',d.data->>'$.reviewer','contract_version',coalesce(d.data->>'$.contract.version',0),'contract_accepted_at',${accepted},'created_at',d.data->>'$.created_at')`;
    const fact =
      table === 'deliveries'
        ? ''
        : `INSERT INTO delivery_inbox_facts(project_id,delivery_id,source_table,source,delivery) SELECT ${projectId},d.id,'${table}',${factJson(table, 'NEW')},${summary} FROM deliveries d WHERE d.id=${deliveryId} AND d.data->>'$.project_id'=${projectId};`;
    for (const event of ['INSERT', 'UPDATE']) {
      const name = `delivery_inbox_${table}_${event.toLowerCase()}`;
      db.exec(`DROP TRIGGER IF EXISTS ${name};
      CREATE TRIGGER ${name} AFTER ${event} ON ${table}
      WHEN ${deliveryId} IS NOT NULL AND (EXISTS(SELECT 1 FROM delivery_coordinators c WHERE c.id=${projectId} AND (json_type(c.data,'$.delivery_ids')='null' OR EXISTS(SELECT 1 FROM json_each(c.data,'$.delivery_ids') WHERE value=${deliveryId}))) OR EXISTS(SELECT 1 FROM deliveries d WHERE d.id=${deliveryId} AND d.data->>'$.project_id'=${projectId} AND d.data->>'$.owner_bot_id' IS NOT NULL))
      BEGIN ${fact}
        INSERT INTO delivery_inbox_refresh(delivery_id,project_id,generation,next_check) VALUES(${deliveryId},${projectId},1,0) ON CONFLICT(delivery_id) DO UPDATE SET generation=generation+1,next_check=0;
      END;`);
    }
  }
}

export class Store {
  readonly db: DatabaseSync;
  private readonly lists = new Map<Table, readonly Entity[]>();
  private listed = { version: -1, changes: -1 };
  private readonly statements = new Map<string, StatementSync>();
  constructor(
    readonly file: string,
    readonly now: () => number = Date.now,
  ) {
    if (file !== ':memory:' && !existsSync(file)) {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      closeSync(openSync(file, 'wx', 0o600));
    }
    try {
      this.db = new DatabaseSync(file);
    } catch (cause) {
      throw Object.assign(new DomainError('schema_corrupt', 'Database could not be opened'), {
        cause,
      });
    }
    try {
      let version: number;
      let empty: boolean;
      try {
        version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version);
        empty = !this.db.prepare('SELECT 1 FROM sqlite_schema').get();
      } catch (cause) {
        throw Object.assign(
          new DomainError('schema_corrupt', 'Database schema could not be read'),
          { cause },
        );
      }
      if (version !== SCHEMA_VERSION && !(version === 0 && empty))
        throw new DomainError(
          'schema_incompatible',
          `Database schema version ${version} does not match ${SCHEMA_VERSION}; delete ${file} and restart Pantheon`,
        );
      this.db.exec('PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
      this.transaction(() => {
        if (version !== 0) addTables(this.db);
        else {
          createSchema(this.db);
          this.db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
        }
        addInboxTriggers(this.db);
      });
      if (file !== ':memory:') chmodSync(file, 0o600);
      this.db.exec('PRAGMA journal_mode=WAL;');
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      if (result instanceof Promise) throw new Error('Transaction callbacks must be synchronous');
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.lists.clear();
      throw error;
    }
  }
  statement(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }
  private changes(): number {
    return Number(this.statement('SELECT total_changes() AS n').get()!.n);
  }
  private write<R>(table: Table | undefined, run: () => R): R {
    const synced = this.changes() === this.listed.changes;
    const result = run();
    if (table) this.lists.delete(table);
    if (synced) this.listed.changes = this.changes();
    return result;
  }
  get<T extends Entity>(table: Table, key: string): T | undefined {
    const row = this.statement(`SELECT data FROM ${table} WHERE id=?`).get(key) as
      { data: string } | undefined;
    return row ? readRow<T>(row.data) : undefined;
  }
  must<T extends Entity>(table: Table, key: string): T {
    const value = this.get<T>(table, key);
    if (!value) throw new DomainError('not_found', `${table}/${key}`);
    return value;
  }
  list<T extends Entity>(table: Table): T[] {
    const version = Number(this.statement('PRAGMA data_version').get()!.data_version);
    const changes = this.changes();
    if (version !== this.listed.version || changes !== this.listed.changes) {
      this.lists.clear();
      this.listed = { version, changes };
    }
    let rows = this.lists.get(table);
    if (!rows) {
      rows = (
        this.statement(`SELECT data FROM ${table} ORDER BY rowid`).all() as { data: string }[]
      ).map((r) => frozen(readRow(r.data)));
      this.lists.set(table, rows);
    }
    return [...rows] as T[];
  }
  insert<T extends Entity>(table: Table, value: T): T {
    this.write(table, () =>
      this.statement(`INSERT INTO ${table} (id,revision,data) VALUES(?,?,?)`).run(
        value.id,
        value.revision,
        JSON.stringify(value),
      ),
    );
    return value;
  }
  update<T extends Entity>(table: Table, value: T, expected: number): T {
    const next = { ...value, revision: expected + 1 };
    const result = this.write(table, () =>
      this.statement(`UPDATE ${table} SET revision=?,data=? WHERE id=? AND revision=?`).run(
        next.revision,
        JSON.stringify(next),
        value.id,
        expected,
      ),
    );
    if (Number(result.changes) !== 1)
      throw new DomainError('revision_conflict', `Stale ${table}/${value.id}`);
    return next;
  }
  remove(table: Table, key: string, expected: number): void {
    const result = this.write(table, () =>
      this.statement(`DELETE FROM ${table} WHERE id=? AND revision=?`).run(key, expected),
    );
    if (Number(result.changes) !== 1)
      throw new DomainError('revision_conflict', `Stale ${table}/${key}`);
  }
  saveVisual(value: Visual): Visual {
    this.write('visuals', () =>
      this.statement('UPDATE visuals SET revision=?,data=? WHERE id=?').run(
        value.revision,
        JSON.stringify(value),
        value.id,
      ),
    );
    return value;
  }
  projectIntro(projectId: string): ProjectIntro | undefined {
    const row = this.statement('SELECT data FROM project_intros WHERE project_id=?').get(
      projectId,
    ) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as ProjectIntro) : undefined;
  }
  detachProjectIntroSession(sessionId: string): void {
    this.write(undefined, () =>
      this.statement(
        "UPDATE project_intros SET data=json_set(data,'$.session_id',NULL) WHERE json_extract(data,'$.session_id')=?",
      ).run(sessionId),
    );
  }
  saveProjectIntro(intro: ProjectIntro): void {
    this.write(undefined, () =>
      this.statement(
        'INSERT INTO project_intros VALUES(?,?) ON CONFLICT(project_id) DO UPDATE SET data=excluded.data',
      ).run(intro.project_id, JSON.stringify(intro)),
    );
  }
  deleteProjectIntro(projectId: string): void {
    this.write(undefined, () =>
      this.statement('DELETE FROM project_intros WHERE project_id=?').run(projectId),
    );
  }
  event(
    kind: string,
    entity: Entity,
    project_id: string,
    payload: unknown,
    causation_id = '',
  ): Event {
    const event = {
      event_id: id(),
      kind,
      aggregate_id: entity.id,
      aggregate_revision: entity.revision,
      project_id,
      causation_id,
      created_at: this.now(),
      payload,
    };
    const result = this.write(undefined, () =>
      this.statement(
        'INSERT INTO events(event_id,kind,aggregate_id,aggregate_revision,project_id,causation_id,created_at,payload) VALUES(?,?,?,?,?,?,?,?)',
      ).run(
        event.event_id,
        kind,
        entity.id,
        entity.revision,
        project_id,
        causation_id,
        event.created_at,
        JSON.stringify(payload),
      ),
    );
    return { ...event, sequence: Number(result.lastInsertRowid) };
  }
  events(
    after = 0,
    project_id?: string,
    limit = 256,
    kinds?: readonly string[],
    session_id?: string,
  ): Event[] {
    const rows = this.statement(
      `SELECT * FROM events WHERE sequence>?${project_id ? ' AND project_id=?' : ''}${
        kinds ? ` AND kind IN (${kinds.map(() => '?').join(',')})` : ''
      }${
        session_id
          ? ` AND (aggregate_id=? OR aggregate_id IN (SELECT id FROM session_turns WHERE data->>'$.session_id'=?) OR (kind LIKE 'approval.%' AND payload->>'$.session_id'=?))`
          : ''
      } ORDER BY sequence LIMIT ?`,
    ).all(
      after,
      ...(project_id ? [project_id] : []),
      ...(kinds ?? []),
      ...(session_id ? [session_id, session_id, session_id] : []),
      limit,
    ) as unknown as (Omit<Event, 'payload'> & { payload: string })[];
    return rows.map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
  }
  kindEvents(project_id: string, kinds: string[]): Event[] {
    const rows = this.statement(
      `SELECT * FROM events INDEXED BY events_project_kind WHERE project_id=? AND kind IN (${kinds.map(() => '?').join(',')}) ORDER BY sequence`,
    ).all(project_id, ...kinds) as unknown as (Omit<Event, 'payload'> & { payload: string })[];
    return rows.map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
  }
  kindEventsSince(project_id: string, kinds: string[], since: number): Event[] {
    const rows = this.statement(
      `SELECT * FROM events INDEXED BY events_diagnostic_window WHERE project_id=? AND kind IN (${kinds.map(() => '?').join(',')}) AND created_at>=? ORDER BY sequence`,
    ).all(project_id, ...kinds, since) as unknown as (Omit<Event, 'payload'> & {
      payload: string;
    })[];
    return rows.map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
  }
  windowEvents(
    projectId: string,
    kinds: readonly string[],
    from: number,
    to: number,
    limit: number,
    laneKey?: string,
  ): Event[] {
    const query = this.statement(
      `SELECT sequence, event_id, kind, aggregate_id, aggregate_revision, project_id,
         causation_id, created_at, json_object(
           'turn_id', payload ->> '$.turn_id', 'tool_call_id', payload ->> '$.tool_call_id',
           'parent_tool_use_id', payload ->> '$.parent_tool_use_id',
           'duration_ms', payload ->> '$.duration_ms', 'ok', payload -> '$.ok',
           'name', CASE WHEN kind='agent.tool.started' THEN payload ->> '$.name' END,
           'decided_by', CASE WHEN kind IN ('approval.approved', 'approval.rejected') THEN payload ->> '$.decided_by' END,
           'session_id', payload ->> '$.session_id', 'commit', payload ->> '$.commit',
           'run_id', payload ->> '$.run_id', 'task_id', payload ->> '$.task_id',
           'task_ids', payload -> '$.task_ids', 'requested_at', payload ->> '$.requested_at',
           'wait', payload ->> '$.wait', 'state', payload ->> '$.state',
           'error', CASE WHEN kind='turn.failed' THEN payload ->> '$.error' END
         ) AS payload FROM events WHERE project_id=? AND kind=? AND created_at BETWEEN ? AND ?
         ${
           laneKey === undefined
             ? ''
             : `AND (aggregate_id=? OR payload ->> '$.session_id'=?
           OR (kind LIKE 'turn.%' AND aggregate_id IN
             (SELECT id FROM session_turns WHERE data ->> '$.session_id'=?))
           OR (kind LIKE 'approval.%' AND aggregate_id IN
             (SELECT aggregate_id FROM events WHERE project_id=? AND kind='approval.requested'
               AND payload ->> '$.session_id'=? AND created_at BETWEEN ? AND ?)))`
         }
         ORDER BY created_at DESC, sequence DESC LIMIT ?`,
    );
    type Row = Omit<Event, 'payload'> & { payload: string };
    return kinds
      .flatMap(
        (kind) =>
          query.all(
            projectId,
            kind,
            from,
            to,
            ...(laneKey === undefined
              ? []
              : [laneKey, laneKey, laneKey, projectId, laneKey, from, to]),
            limit,
          ) as unknown as Row[],
      )
      .sort((a, b) => b.created_at - a.created_at || b.sequence - a.sequence)
      .slice(0, limit)
      .reverse()
      .map((row) => ({ ...row, payload: JSON.parse(row.payload) }));
  }
  eventSpan(aggregate_id: string): { first: number; last: number } | null {
    const row = this.statement(
      'SELECT min(created_at) AS first, max(created_at) AS last FROM events WHERE aggregate_id=?',
    ).get(aggregate_id) as { first: number | null; last: number | null };
    return row.first === null ? null : { first: row.first, last: row.last! };
  }
  cursor(): number {
    const row = this.statement("SELECT seq FROM sqlite_sequence WHERE name='events'").get();
    return Number(row?.seq ?? 0);
  }
  pruneEvents(beforeSequence: number): void {
    this.write(undefined, () =>
      this.transaction(() => {
        this.statement('DELETE FROM events WHERE sequence<?').run(beforeSequence);
        const row = this.statement('SELECT min(sequence) AS n FROM events').get() as {
          n: number | null;
        };
        this.statement(
          'INSERT INTO event_retention VALUES(1,?) ON CONFLICT(id) DO UPDATE SET horizon=excluded.horizon',
        ).run(row.n ?? this.cursor() + 1);
      }),
    );
  }
  eventHorizon(): number {
    const row = this.statement('SELECT horizon FROM event_retention WHERE id=1').get() as
      { horizon: number } | undefined;
    return row?.horizon ?? 1;
  }
  receipt(key: string): { input_hash: string; receipt: unknown } | undefined {
    const row = this.statement('SELECT * FROM inbox WHERE source_key=?').get(key) as
      { input_hash: string; receipt: string } | undefined;
    return row && { input_hash: row.input_hash, receipt: JSON.parse(row.receipt) };
  }
  remember(key: string, inputHash: string, receipt: unknown): void {
    this.write(undefined, () =>
      this.statement('INSERT INTO inbox VALUES(?,?,?)').run(
        key,
        inputHash,
        JSON.stringify(receipt),
      ),
    );
  }
  enqueue(kind: string, payload: unknown): string {
    const key = id();
    this.write(undefined, () =>
      this.statement('INSERT INTO outbox(id,kind,payload) VALUES(?,?,?)').run(
        key,
        kind,
        JSON.stringify(payload),
      ),
    );
    return key;
  }
  pending(): Outbox[] {
    return this.statement(
      "SELECT * FROM outbox WHERE state='pending' ORDER BY rowid",
    ).all() as unknown as Outbox[];
  }
  mark(key: string, state: Outbox['state']): void {
    this.write(undefined, () =>
      this.statement('UPDATE outbox SET state=? WHERE id=?').run(state, key),
    );
  }
  close(): void {
    this.db.close();
    this.statements.clear();
  }
}

export class ArtifactFiles {
  failpoint: (name: string) => void = () => {};
  constructor(readonly directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  put(bytes: Uint8Array): { hash: string; uri: string } {
    const hash = createHash('sha256').update(bytes).digest('hex'),
      uri = path.join(this.directory, hash);
    if (!existsSync(uri)) {
      const temp = path.join(this.directory, `.${id()}.tmp`),
        fd = openSync(temp, 'wx', 0o600);
      try {
        writeFileSync(fd, bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      this.failpoint('before_artifact_rename');
      renameSync(temp, uri);
      const dirfd = openSync(this.directory, 'r');
      try {
        fsyncSync(dirfd);
      } finally {
        closeSync(dirfd);
      }
      this.failpoint('after_artifact_rename_before_db');
    }
    return { hash, uri };
  }
  valid(hash: string): boolean {
    if (!/^[a-f0-9]{64}$/.test(hash)) return false;
    try {
      return (
        createHash('sha256')
          .update(readFileSync(path.join(this.directory, hash)))
          .digest('hex') === hash
      );
    } catch {
      return false;
    }
  }
  collect(referenced: Set<string>, removed: string[] = []): number {
    let count = 0;
    for (const file of readdirSync(this.directory))
      if (
        (/^[a-f0-9]{64}$/.test(file) || /^\.[a-f0-9-]+\.tmp$/.test(file)) &&
        !referenced.has(file)
      ) {
        unlinkSync(path.join(this.directory, file));
        removed.push(file);
        count++;
      }
    return count;
  }
}
