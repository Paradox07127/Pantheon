# 0007 apps/daemon: decisions moved out of comments

Status: accepted, 2026-11-30

These decisions were comments in `apps/daemon` until ADR 0001 removed comments from production code. Each section is a source file under `apps/daemon/`; each entry starts with the symbol it constrains.

## `src/index.ts`

- `project.deliveries` and `delivery.read` are user reads of the same live projection. An individual work item can be reopened by ID independently of the current checkout.
- `project.range_reviews` dispatches to the project-scoped user read. Both CLI and desktop ranges are discoverable after reconnect.
- `buildTime`: The daemon reads its build time once at module load, so a rebuild on disk while it runs cannot change the build_time_ms that /health reports for the running process.
- `issueLines`: issueLines formats a schema validation error as one 'path: message' line per issue by reading the error's issues field structurally, because the daemon package deliberately does not depend on zod.
- `TRACE_HINT_MS`: TRACE_HINT_MS (300 ms) debounces trace file watcher events: events closer together than this start a single trace scan.
- `TRACE_CATCHUP_MS`: While a trace scan is behind, the next background batch starts TRACE_CATCHUP_MS (250 ms) later, leaving the event loop free for command delivery and the event stream between batches.
- `SESSION_CREDENTIAL_MS`: A session credential expires 24 hours after its last use (each authenticated call extends it); closing the session revokes it earlier.
- `QUIET_TICK_MS`: The control tick is skipped while the store has had no writes since the last tick began and no change was announced, but at most for QUIET_TICK_MS (1 s); after that a tick runs anyway.
- `LIST_READ_WAIT_MS`: session.list waits at most LIST_READ_WAIT_MS (1.5 s) for worktree Git reads; it must stay well under the desktop app's 5 s default query timeout.
- `AuthRegistry.current`: AuthRegistry.current checks a token without extending a session credential's expiry, unlike authenticate; long-lived sockets use it to recheck validity so a socket alone does not keep a credential alive.
- `AuthRegistry.authenticate`: authenticate slides a session credential's expiry forward on every call, so a session that keeps calling the daemon keeps its credential.
- `reclaimHolderAlive`: A reclaim file's holder counts as still running only if its pid is alive and, when a start time was recorded, the process with that pid has the same start time; this guards against pid reuse after a crash.
- `acquireLock`: When the lock socket is stale, only one starting daemon may replace it: it claims a .reclaim file naming its pid and process start time, and a reclaim file left by a crashed starter is detected via that identity and removed.
- `acquireLock`: The reclaim file is written to a staging path and hard-linked into place so another starter never sees it without the pid content.
- `startDaemon`: A session receives its credential as a path to a 0600 token file, never as an argument or environment variable, because other processes of the same user can read argv and env.
- `startDaemon`: The session-tokens folder is wiped at daemon start, but the personal-keys folder is kept because personal keys outlive the daemon.
- `startDaemon`: At startup, a personal key file renamed to .revoked whose row is still unrevoked means a revoke crashed before its commit; the daemon completes the revoke in the store.
- `revokePersonalKey`: revokePersonalKey renames the token file to .revoked instead of deleting it, so a revoke whose transaction rolls back can restore the file via restorePersonalKey.
- `revokePersonalKey`: If the user already deleted a personal key's token file, revoke writes an empty .revoked marker; restorePersonalKey treats an empty marker as 'no file to restore' and just deletes it.
- `startDaemon`: The 1 MiB request body limit applies to every route except /v1/attachments, which has its own 20 MiB limit on its route.
- `startDaemon (app.onError)`: Request failures are logged with console.error because the desktop app redirects the daemon's stderr to daemon.log; that file is the daemon's error log.
- `/health`: /health reports restart_required when the node binary this daemon runs from no longer exists, because an app upgrade can delete it and then every child process the daemon spawns with it would fail.
- `prefetch`: A session list answers after at most LIST_READ_WAIT_MS of worktree Git reads; reads that finish later still update state and emit an event rather than being dropped.
- `withRuntimeDeadline`: Runtime discovery queries get a 12 s daemon-side deadline because Claude discovery may take about ten seconds; the desktop's 15 s timeout for these queries sits above it.
- `GET /v1/:method`: The generic GET /v1/:method query route must be registered after all explicit GET /v1/* routes; registered first, it would capture them and answer 404.
- `totalChanges`: SQLite total_changes() counts only this connection's writes; the tick uses it as the store's write counter because the daemon's single connection performs all store writes.
- `ticking`: An interval beat that fires while a tick is running returns without touching the quiet-tick start mark, since it would only find the control busy.
- `announced`: An 'events' emission outside a tick sets announced so the next beat ticks even if the store write count is unchanged, because the control may have changed state only in memory; a tick announces its own changes at its end, so events during a tick do not set it.
- `startDaemon (trace watchers)`: File watcher events on the Claude, Codex and native session folders are only hints that trigger an earlier trace scan; the periodic TRACE_SCAN_MS interval remains the source of truth and finds anything a watcher misses, so watcher errors are ignored.

## `src/main.ts`

- `(entry)`: The daemon entry enables source maps first and then loads every other module with dynamic import, because only modules loaded after process.setSourceMapsEnabled(true) get stack frames mapped to TypeScript sources; static imports would load before it.
- `workspaceRoot`: When PANTHEON_DATA_DIR is set (tests, acceptance runs), session worktrees go next to that data directory instead of ~/.pantheon/worktrees, so such runs never create worktrees in the real home.
- `protectionPaths.desktopUserDataDir`: protectionPaths.desktopUserDataDir is always the desktop app's userData folder, independent of --data-dir, so it stays protected even when the daemon runs with another data directory.
- `protectionPaths.codexHome`: codexHome is hardcoded to ~/.codex because the native runtime environment allowlist drops CODEX_HOME, so Codex sessions always use ~/.codex regardless of the user's CODEX_HOME.
- `turnSummarizer`: The turn summarizer reads the Claude binary from runtime config on every summary rather than once at startup, because runtime.config.set can change the binary while the daemon runs.

## `src/runtime-otel.ts`

- `runtimeLogBatch`: The OTLP export sends only allowlisted lifecycle metadata (ids, sequence, durations, validated session and tool call ids); inputs, outputs, native transcript text and file paths never leave the machine. New attributes must keep to this privacy rule.
- `startRuntimeOtel`: The OTLP exporter is a bounded asynchronous tail of the event store: after a failed send it retries the same batch with backoff, and on daemon restart it begins at the live cursor, so events from before the restart are not exported.
- `startRuntimeOtel`: The exporter records the store head before reading; when a read returns fewer than BATCH events it has seen every row up to that head, so the cursor jumps to the head and skips a tail of events of non-exported kinds.
