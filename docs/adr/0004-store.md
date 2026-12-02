# 0004 packages/store: decisions moved out of comments

Status: accepted, 2026-11-30

These decisions were comments in `packages/store` until ADR 0001 removed comments from production code. Each section is a source file under `packages/store/`; each entry starts with the symbol it constrains.

## `src/index.ts`

- `migrations version 6`: Schema migration 6 removes `instructions` from every agent that is not a custom-template agent, because a template's role prompt now lives in code and stored instructions hold only the user's own text (which only custom agents had); it also removes the app_debug tool group, which no profile chooses any more.
- `migrations version 11`: SQLite uses an expression index only when the query writes the indexed expression exactly the same way (for example json_extract(data,'$.project_id')); queries on board_plans, improvements and session_turns must keep that spelling or the indexes from migration 11 go unused.
- `migrations version 17`: Migration 17 rewrote review finding outcomes to the four-value set fixed, intentional, not_worth_it and wrong, mapping the old adopted to fixed and dismissed to wrong.
- `migrations version 18`: Migration 18 creates a new setting_change_proposals table instead of reshaping setting_proposals, which is left holding rows of the earlier proposal shape and must not be read as the new shape.
- `migrations version 19`: A project_plans row's id is the project id, so the table needs no separate project index.
- `migrations version 23`: Migration 23 creates every delivery, review-experiment, review-strategy and coordinator table in one step, because none of them shipped in a release before it. A database that ran an unreleased build with schema 24 to 33 cannot open; start it from a v22 backup. Deliveries index review and landing attempts by their explicitly assigned delivery ID, and existing attempts keep their original ownership. Replaced delivery contracts are archived by delivery ID and version, independent of event retention. Writer handoffs allow one active authorization per delivery and one receipt per native turn. A partial unique index allows one queued, dispatched or acknowledged review authorization per delivery, and the review transaction stores its ID with the reviewer turn and outbox entry. The project_turn_usage backfill runs on the turns and budgets a v22 database already holds.
- `Store.lists`: Store.lists caches the parsed rows of each listed table; the rows are shared by every list() caller and therefore frozen. A write through this Store invalidates only its own table, while a rollback, another connection's commit, or a write made directly on db (detected when total_changes differs from the count recorded after this Store's last write, or PRAGMA data_version changes) invalidates the whole cache.
- `Store constructor (migration backup)`: The pre-migration backup uses VACUUM INTO on a second, read-only connection because VACUUM INTO cannot run inside the main connection's open transaction; the write lock the main connection holds keeps the second connection's snapshot, including committed WAL pages, current and consistent.
- `Store constructor`: When opening an existing database fails before it became writable, the Store deletes any -wal or -shm sidecar files that did not exist before, because a read-only WAL connection can create empty sidecars just by inspecting the schema.
- `Store.statement`: Store.statement caches one prepared statement per SQL string on the connection and shares it, so it must not be used for a read that is still being iterated while the same SQL runs again.
- `Store.write`: Store.write's callback may change at most the one listed table it names (or no listed table when table is undefined); otherwise the list cache would keep stale rows for the other table.
- `Store.list`: Store.list returns every row of the table in insertion (rowid) order; the row objects are frozen and shared through the cache, while the returned array is a fresh copy the caller may modify.
- `Store.saveVisual`: A visual's revision counts redraws only; saveVisual writes the given revision unchanged so that board metadata updates and session detachment do not bump it, unlike Store.update which increments revision.

## Review experimentation

- Migration 25 adds project review experiments with one active experiment per project. Exposures live on Review records and resolve to exact delivery contract and gate receipts. Rollback stops enrollment and retains experiment history.

## Commit watches, usage and delivery attention

- Migration 27 gives each delivery one armed commit watch and each watch a unique linked review dispatch. The daemon stores the precise source, target and comparison base when it consumes the authority. Poll timing can change without changing the public watch revision.
- Migration 28 stores one input usage fact per terminal turn with its first event sequence. Known late usage updates the existing fact. Event pruning leaves those facts intact. An existing budget gains a sequence cutoff if its activation event is available. If prior event pruning removed evidence of the cutoff, automation pauses until the user starts a new budget period.
- Migration 29 stores read receipts for scoped delivery attention. Acknowledging an item leaves its source watch, review and landing records in place and persists independently of the event stream.

## Project review strategy

- Migration 30 stores project evaluator mappings and signed evidence receipts. Candidate history retains each verified envelope hash, issuer and mapping revision.
- Migration 31 stores time-limited and count-limited strategy adoptions by project, root and reviewer. Each review keeps the exact adoption reference and input digests. The reservation and increment share the review creation transaction. Revocation cannot alter an already sent native turn.
