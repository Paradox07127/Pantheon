# 0004 packages/store: decisions moved out of comments

Status: accepted, 2026-11-30

These decisions were comments in `packages/store` until ADR 0001 removed comments from production code. Each section is a source file under `packages/store/`; each entry starts with the symbol it constrains.

## `src/index.ts`

- `SCHEMA_VERSION`: The store has one schema and no migrations. Opening an empty database creates every table, index and trigger in one transaction and sets user_version to SCHEMA_VERSION; a database with any other user_version, or a version-0 file that already holds tables, is refused with schema_incompatible and left untouched. The fix is to delete that sqlite file and restart.
- `Store.lists`: Store.lists caches the parsed rows of each listed table; the rows are shared by every list() caller and therefore frozen. A write through this Store invalidates only its own table, while a rollback, another connection's commit, or a write made directly on db (detected when total_changes differs from the count recorded after this Store's last write, or PRAGMA data_version changes) invalidates the whole cache.
- `Store.statement`: Store.statement caches one prepared statement per SQL string on the connection and shares it, so it must not be used for a read that is still being iterated while the same SQL runs again.
- `Store.write`: Store.write's callback may change at most the one listed table it names (or no listed table when table is undefined); otherwise the list cache would keep stale rows for the other table.
- `Store.list`: Store.list returns every row of the table in insertion (rowid) order; the row objects are frozen and shared through the cache, while the returned array is a fresh copy the caller may modify.
- `Store.saveVisual`: A visual's revision counts redraws only; saveVisual writes the given revision unchanged so that board metadata updates and session detachment do not bump it, unlike Store.update which increments revision.

## Review experimentation

- The store keeps project review experiments with one active experiment per project. Exposures live on Review records and resolve to exact delivery contract and gate receipts. Rollback stops enrollment and retains experiment history.

## Commit watches, usage and delivery attention

- Each delivery has one armed commit watch and each watch a unique linked review dispatch. The daemon stores the precise source, target and comparison base when it consumes the authority. Poll timing can change without changing the public watch revision.
- The store keeps one input usage fact per terminal turn with its first event sequence. Known late usage updates the existing fact. Event pruning leaves those facts intact. An existing budget gains a sequence cutoff if its activation event is available. If prior event pruning removed evidence of the cutoff, automation pauses until the user starts a new budget period.
- The store keeps read receipts for scoped delivery attention. Acknowledging an item leaves its source watch, review and landing records in place and persists independently of the event stream.

## Project review strategy

- The store keeps project evaluator mappings and signed evidence receipts. Candidate history retains each verified envelope hash, issuer and mapping revision.
- The store keeps time-limited and count-limited strategy adoptions by project, root and reviewer. Each review keeps the exact adoption reference and input digests. The reservation and increment share the review creation transaction. Revocation cannot alter an already sent native turn.
