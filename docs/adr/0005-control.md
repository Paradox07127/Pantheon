# 0005 packages/control: decisions moved out of comments

Status: accepted, 2026-11-30

These decisions were comments in `packages/control` until ADR 0001 removed comments from production code. Each section is a source file under `packages/control/`; each entry starts with the symbol it constrains.

## `src/admission.ts`

- `isolationWaived`: ACP runtimes and OpenCode are allowed to run without verified execution isolation by default; the user's per-runtime unverified_isolation setting overrides that default either way.

## `src/agent.ts`

- `process identity update`: When reading a session process's start time fails, control keeps the pid-only identity, which counts as unverified and is treated fail-closed (never trusted as the same process).
- `acceptNativeId`: Adapters report the same native session handle many times per launch, so acceptNativeId records an agent.native_id_rejected event only once per refused native id.
- `turnDelivery`: turnDelivery must be called inside the same store transaction that changes the turn's execution state.
- `session.started handling`: On session.started the session's reported_model is overwritten with the event's value even when absent: an absent vendor report means the model is unknown, also after a resumed query, and must not keep the earlier value.
- `title.generated handling`: A generated title never replaces a name the user gave, and a task session keeps its task's name; only sessions whose title is not user-set and that have no task take a runtime-generated title.
- `stopSession`: stopSession computes the adapter deadline and its own 10 s timeout from real time (Date.now), not the store clock, because adapters wait in real time while the store clock may be virtual.

## `src/app-settings.ts`

- `app.settings.set`: In app.settings.set, quiet_hours null clears the quiet hours, while an absent quiet_hours leaves them unchanged.

## `src/approvals.ts`

- `approvalInputSummary`: For shell tools the approval summary is only the command string, because the command is the request itself and the other input fields only describe it.
- `approvalBindingCurrent`: approvalBindingCurrent only checks that the approval's session is not closed; the caller must check separately that the approval is still pending.
- `requestApproval`: No permission rule is derived from a truncated tool input, because a rule built from a truncated trace could cover more than the user saw.
- `resolvePermission`: A permission request the adapter withdrew (cancelled) is recorded as void with reason session_lost, not as rejected by the user, because no answer to it ever reached the runtime.
- `recordAnswerDelivery`: recordAnswerDelivery keeps only the latest delivery failure of an answer on the approval; calling it with error undefined clears delivery_error and records approval.delivered.
- `deliverPermissionAnswer`: An answer to an approval of an ended (closed, finished or archived) session counts as delivered, because no process remains that it could reach; a running session without a live handle is a delivery failure.
- `deliverPermissionAnswer`: When the runtime refuses a non-deny answer, it still holds the request, so the approval goes back to pending (with the refusal recorded) for the user to answer again.
- `deliverPermissionAnswer`: Accepting an ExitPlanMode plan: approval.respond already stored permission_mode ask on the session; the live native session is switched to ask only after the runtime accepted the answer.
- `settleApproval`: settleApproval writes the decision and answers into the approval and queues delivery to its runtime; when a command is passed, the approval must still have the revision the command expects, otherwise it returns revision_conflict.

## `src/baseline-facts.ts`

- `unquote`: Git C-quotes paths that contain unusual bytes; the quoted form holds octal escapes of the UTF-8 bytes, so unquote rebuilds the byte sequence and decodes it as UTF-8 rather than unescaping characters.
- `manifest`: A package.json that does not parse contributes no scripts and no dependencies to baseline facts; the scan does not fail on it.
- `manifest`: For pyproject.toml and Cargo.toml, the baseline manifest reader takes entries only from tables whose name ends in scripts or dependencies, plus PEP 621 dependency arrays; it is a line scanner, not a TOML parser.
- `collectTextCounts`: collectTextCounts uses the same file scan as baseline facts for folders outside Git, but for Git roots it counts all tracked regular text files rather than the scan's subset.
- `checklist item hash`: A checklist item's hash is the sha256 of its text; a repeated text in the same file hashes text plus newline plus its occurrence number, while the first occurrence keeps the hash of the text alone, so existing hashes stay stable when duplicates are added.
- `folder listing`: In a Git folder the file listing holds tracked and unignored files; untracked entries are prefixed with '? ' and nested repositories end in a slash.
- `code composition`: In a Git folder, code composition (file types and directories) counts tracked files only, because ignored evidence and build output would swamp it.
- `committed`: A tracked file with uncommitted changes is dropped from the last-commit-time map, so its age is taken from the file itself rather than from its last commit.

## `src/baseline.ts`

- `baselineRuntime`: A runtime whose binary did not answer `--version` is registered with version 'unprobed'; baselineRuntime never picks such a runtime for a baseline.
- `writeProjectConfig`: writeProjectConfig refuses when .pantheon, its config.json or its .gitignore is a symbolic link, because a link committed to the repository would carry the write outside the project.
- `writeProjectConfig`: writeProjectConfig registers a rollback that restores the config file, .gitignore and directory, because the confirm command can still fail after this write while writing a later folder.
- `project.baseline.start preparer`: For a Git folder the baseline start reuses the HEAD read with its facts to decide whether it has a commit; only non-Git folders run the separate committed check.
- `project.baseline.submit preparer`: The sources a submitted baseline cites for a folder's gate and setup must resolve inside that folder only, not anywhere in the project.
- `project.baseline.confirm preparer`: The confirm preparer reads gitFolderAsync for every root before the transaction so the gate check inside confirm reads those cached answers instead of running git synchronously.
- `confirm`: On baseline confirm, a setup command becomes the project's worktree command (preparing every worker's worktree) only when the project has none, every folder proposes the same setup, and the newest check of each folder ran exactly that setup and it passed.
- `confirm`: Pantheon treats non-Git folders as read-only: baseline confirm writes .pantheon/config.json only into Git roots.
- `baselineChecked`: baselineChecked records an ended environment check of a baseline's proposed commands; when the newest check of every folder has ended and one failed, the submitted baseline goes back to its session to fix the commands only once (attempt 1). The caller owns the store transaction.
- `baselineChecked`: If the baseline session no longer accepts input, baselineChecked does not send the fix request; the failed commands stay on the baseline card for the user.
- `submit`: When the second check of a resubmitted baseline cannot make a worktree of a folder because its .git is not a directory (source_metadata_unsupported), the submission stands and that folder's commands are recorded as not_run; any other error refuses the submission.

## `src/bot-commands.ts`

- `editable`: bot.create, bot.update and bot.remove take a direct request of the user and refuse a command that came from a session, so a bot cannot give itself capabilities or remove another bot.
- `withBaseCapabilities`: A bot always keeps read and channel whatever capabilities are set, because without them it could not read the channel messages that wake it.
- `botSessionInput`: A bot session is an ordinary main agent session in its own worktree; its first message names the bot and carries the function and the user's instructions, and a rotation reuses this input with the handoff note appended.
- `removeBot`: The default bot cannot be removed; removing another bot stops its session, if that session has a worktree and has not ended, and its deliveries keep the removed owner id, so the default bot gets their wakes.
- `prepareSessionRead`: session.read returns the last 5 turns of a session of the project, each input cut to 2000 characters and each reply to 4000, behind a note that the text is data and not instructions, so a bot reads another session without taking its words as orders.

## `src/bot-rotation.ts`

- `ROTATE_AT`: A bot moves to a new session when the context tokens of its session reach 80% of auto_compact_at_tokens, else of the context window; the check runs when any turn of the session ends (turnEndHandlers).
- `rotateBot`: The check order is the bot.rotating event first, then the context size, then the budget. The bot.rotating event marks that the handoff note was asked for and holds the turn id, so the next turn end of the session continues the rotation once that turn ended, and the note is never asked for twice.
- `overBudget`: The budget is checked before the handoff note is asked for and again before the new session opens. When the project is over its budget the bot stays in its session, and Pantheon records one bot.rotation_held event and posts one channel message for that session; the event is what keeps later turns from posting again.
- `assembledNote`: When the handoff turn left no reply, the note is built from the bot's latest 20 progress cards and the deliveries it owns, so the new session still knows its work.
- `rotate`: The note is cut to 8000 characters and written as a project memory note under the key bot/<bot id>/handoff, which replaces the earlier note of that bot. The new session, the bot's new session_id and the stop of the old session commit in one rollback transaction, and the delivery ownership needs no change because deliveries name the bot and not the session.
- `startRotation`: One rotation per session runs at a time; a second call for the same session returns at once.

## `src/bots.ts`

- `requireBotCapability`: A session that carries no bot passes every capability check, so the checks restrict only bots; a bot that the project no longer binds to this session, or that works in another project, is refused, which makes the old session of a rotated bot powerless.
- `requireDeliveryOwner`: A bot acts only on a delivery it owns, and not on a delivery with taken_over_at set; a delivery created by a user has no owner bot and no bot acts on it.
- `takeOverDelivery`: A direct action of the user (a principal without a session) on a delivery that a bot owns sets taken_over_at; it ends the bot's control, and only the delivery.hand_back command clears it. The callers are the contract signature, a handoff offer, a handoff recall, a landing of the delivery, and takeOverSessionDeliveries for a message of the user to a session that the bot started for it.
- `sessionDeliveries`: A session belongs to a delivery of its owner bot when the session was handed the delivery or works on the delivery's branch; this is how a message of the user to a writer session takes over the delivery without naming it.
- `botRefusal`: A landing or a report_ready that a bot queued is checked again when it runs: the bot may have been removed (bot_removed), lost the capability (bot_lacks_land), not owning the delivery (bot_not_owner) or been taken over (delivery_taken_over) since it queued.
- `directs`: A bot directs the sessions it spawned and every session whose owner_bot_id is its id, so a rotated bot keeps its writers, unless the user took over a delivery that the session works on.
- `residentBot`: The project's resident main agent is its default bot; a project that already has a default bot moves it to the new resident session and keeps its name, and a new default bot is named Coordinator, numbered when the name is taken.
- `recordBotCall`: Reads are not audited; every other conductor command and bot tool command of a bot session writes a bot.called event with the delivery or session it acted on.
- `requireAnswerSource`: A bot answers in the user's name, so each answer needs a source the user made. A decision source must be a current decision in project memory with the authority of the user. A quote source must be at least 12 characters after trimming and an exact substring of something the user typed in a session of the project or posted in the channel, because a shorter or loose quote could match any text.
- `userWrote`: Only turns with no origin count as the user's words, and the first turn of a spawned or bot-bound session is skipped because it is the brief that Pantheon or a main agent wrote; channel messages count only when their author is the user.

## `src/branch-landing.ts`

- `squashedAncestor`: An earlier landing whose to_sha git no longer has (the branch was reset and the commit pruned) is skipped; any other git failure blocks the landing with the git error.
- `landTarget`: A branch lands only through the gate of its root; when the root has no gate commands, project.land fails with no_gate_commands carrying project_id, so the client can run project.baseline.start for that project to find gate commands to confirm.
- `landTarget`: A bot lands only a delivery it owns through project.land and never sets allow_gate_change; only the user's Land anyway lets a held landing through.
- `prepareBranchLanding`: project.land reads the checked-out target branch, the branch's commit and their merge base with git before the store transaction; the transaction only re-checks access and inserts the landing.
- `prepareBranchLanding`: The landing worktree's base_sha is set to the merge base right after registration; provisioning keeps a base_sha already set, and landWorkspace rebases from it and locks the target branch named in source_branch.
- `project.landing.cancel`: project.landing.cancel only sets cancel_requested; the landing reads that flag only at points where it can stop without leaving the root half-moved.
- `project.landing.cancel`: A landing that has passed its gate moves the target branch without checking the cancel flag again, so project.landing.cancel refuses once row.landing is set.
- `finish`: finish ends the landing row, marks its job done and queues removal of its worktree in one transaction; a landed row also records its gate command results as the baseline of the target branch.
- `squash`: squash commits base..HEAD of the landing worktree as one commit with the message, using the user's git identity and environment; a worktree that already holds exactly that one commit with that message is left unchanged, so gate progress saved for it stays valid after a restart.
- `squash`: When the squashed commits undo each other there is nothing to commit; squash leaves HEAD at base and the landing lands nothing.
- `squashedAncestor`: squashedAncestor returns the nearest commit HEAD shares with the branch of an earlier squashed landing onto the same root and target, when the target holds that landing's squashed commit but not the shared commit itself; landing rebases from there so already-squashed commits are not replayed.
- `landBranch`: Commits of a branch that already landed squashed would replay onto their own squashed commit, so landBranch rebases from the squashed ancestor when there is one.
- `landBranch`: landBranch re-reads the root's gate commands after it gets its turn on the root, because the gate can be cleared while the landing waits; a cleared gate blocks the landing with no_gate_commands.
- `landBranch owner key`: A branch landing's owner key is land-<id>, never session-<id>, because landing.ts reads an owner key of the session- form as the session whose task rules apply.
- `landBranch gate event`: When the gate starts again after the root moved, the landing drops the earlier run's results and counts another gate run; first_gate_passed keeps the result of the first run.
- `landBranch`: A rebase can drop every commit when the target already has their changes; a landed item whose from_sha equals to_sha is recorded as no_changes.
- `landBranch`: A cancel requested while another landing holds the root ends this landing immediately as cancelled; when its queued turn on the root comes, it does nothing.
- `runLanding`: runLanding runs a queued landing outside the dispatch loop; its landing.run job stays pending until a result commits, so a daemon restart reruns it.

## `src/browser.ts`

- `BrowserRelay.attach`: When several desktop windows are attached to BrowserRelay, the last one attached answers browser tool calls; detaching a window rejects the calls it still holds with browser_unavailable.
- `BrowserRelay.answer`: A browser.result carries exactly one of page and error (the protocol schema guarantees it), so BrowserRelay.answer resolves with page whenever error is absent.

## `src/change-story-check.ts`

- `StoryCheckInput.show`: StoryCheckInput.show returns a file's text at a commit, and null when the file does not exist at that commit.
- `checkStory`: checkStory verifies a model's change story against the diff it was given and trusts nothing the model claims: hunks, acceptance links, anchors and evidence are all recomputed or checked from the diff and gate results.
- `checkStory`: A story card is marked out of scope only when the task has acceptance items and the card cites none; without acceptance items there is no task scope to fall outside of.
- `cardPatch`: cardPatch builds a patch of only the given hunks, meant to be applied in reverse (`git apply -R`) on the story's to_sha.
- `cardPatch`: git apply refuses a patch with a /dev/null side unless it has a new/deleted file mode line, so cardPatch always writes one for added and deleted files.

## `src/change-story-evidence.ts`

- `storyContext`: Gate evidence supports a change story only when it is a recorded run of the same commit and the same gate command configuration (matching check_spec_hash).

## `src/change-story.ts`

- `quote`: Paths and commit messages in the revert commands Pantheon shows are shell-quoted, because the user pastes them into a shell and each must reach git as one argument even with spaces or quotes.
- `shownFiles`: shownFiles reads every file at every commit in a single git cat-file --batch run; a key absent from the result means there is no file (blob) at that path in that commit.
- `shownFiles`: git cat-file --batch input ends each name at a newline, so a path containing a newline can never be looked up; shownFiles skips such paths.
- `shownFiles`: In git cat-file --batch output a missing or ambiguous name has a header ending in missing/ambiguous and no contents; a found object has the header `<oid> <type> <size>` followed by size bytes and a newline.
- `changeStoryDiff`: changeStoryDiff reads the diff by the story's recorded commits, so it shows exactly what the interpreter saw even after the worktree changes or is removed.
- `prepareChangeStory`: change_story.start and change_story.submit read all the git they need before the store transaction; the returned handler only records the command.
- `prepareSubmit`: The story session may not read workspaces, so on change_story.submit the diff is read as the user who started the story, after the session's binding to the story was checked.
- `change_story.revert_patch`: The change_story.revert_patch handler receives its diff from prepareRevertPatch, which reads it before the transaction; the handler must not be called without it.
- `change_story.revert_patch`: The revert commands are one line chained with &&, because separately pasted lines keep running after a failure; git apply --3way stages only the patch, so the commit holds only the revert.

## `src/changes.ts`

- `sessionStatus`: An idle session that has landed and has no commit since (a session that stays open after landing, as a conductor does) shows as merged in the changes list.
- `projectChanges`: projectChanges lists the project's worktree sessions with work to show plus branch landings no session owns; it reads sessions from the session-list cache, so worktree facts not read yet show as unknown.
- `projectChanges`: A queued branch landing has neither started_at nor finished_at, so its row's updated_at is the current store time.
- `projectChanges` projects the outstanding automatic-landing rejection with the original review ID, reviewer, summary and verdict time. A ready session leaves the ready list until a subsequent passing review clears it. The current review remains identifiable during concurrent requests. A completed landing keeps its merged status.
- `changesRead`: project.changes returns the same change rows read_state lists, to any principal project.read admits.
- `changesRead`: As in read_state, once project.read access is checked, changesRead runs the shared reads as the user role, so a session principal sees the same rows the user does.

## `src/channel.ts`

- `channel.post targets`: A message of the user with no known @name goes only to the default bot, and a name no bot has counts as no name; @everyone goes to every bot. A message of a bot goes only to the bots it names, never to itself, and a message without @ reaches nobody, so bots do not answer each other by accident. A progress card reaches nobody.
- `mentioned`: An @ counts only when it does not follow a letter, digit or underscore, so an e-mail address names nobody, and the name must end before a letter, digit or underscore; the longest name wins when one bot name starts another.
- `MAX_HOPS`: A message of the user has hop 0, a message of Pantheon has hop 0, and a message of a bot has the hop of the newest message delivered to that bot plus 1. A message above hop 3 that has targets is stored with truncated and delivered to nobody, so the 4th message of a chain reaches nobody. The newest delivered message stands for the one the bot answers, because a bot has one session and the channel keeps no reply links.
- `channel.post progress`: A bot has at most one progress card for each delivery thread, and a progress post updates that card in place with an updated_at time instead of adding a message; only a bot posts one, and only in a thread.
- `wakeDeliveryBot`: A new decision of a delivery wakes the bot that owns it, the default bot when it has no owner bot, and nobody when the user took the delivery over.
- `wakeDeliveryBot`: A bot stops after STALL_WAKES (3) wakes for one delivery while its state, the JSON of stage, head commit and delivery revision, stays the same. The stop is a channel message in the thread plus paused_at on the stall row, and a paused bot is not woken again for the same state. A wake counts only when the message reached the bot (delivered_to is not empty). A changed state wakes the bot and restarts the count at 1; for a paused bot it also records channel.bot_resumed with the reason progress.
- `resumeThread`: Any message of the user in a delivery thread clears the pause of every bot of that delivery and restarts its count at 0, even when the message names another bot; the pause row keeps its place in seen_cursors under channel-stall:<bot id>:<delivery id>.
- `wakeInboxBots`: The delivery inbox leaves its new decisions in seen_cursors rows named channel-inbox:<delivery id>, and the scheduler tick turns each row into one wake, so decisions that arrive between two ticks reach the bot as one message and count as one wake.
- `bot.tell_user`: A bot may tell the user at most TOLD_PER_HOUR (6) things in the last hour, counted from its told messages; a told message has no target and wakes no bot.
- `bot.follow_up`: A follow-up is a timer of kind bot.follow_up owned by the bot. It fires as a system message to that bot, so the wake limits and the budget apply, and it does nothing for a bot or a project that was removed. At most PENDING_FOLLOW_UPS (10) of one bot wait.

## `src/checkpoint.ts`

- `gitWorkspace`: Only linked worktree workspaces get checkpoints and rollback; a session working in the user's own folder (in-place) gets no hidden checkpoint refs and cannot be rolled back.
- `globalExcludesFile`: The cached core.excludesFile value is keyed by the paths and mtimes of ~/.gitconfig and $XDG_CONFIG_HOME/git/config, the two files git config --global reads, so the value is re-read from git only when one of them changes.
- `globalExcludesFile`: runGit hides the user's global git configuration by default; the core.excludesFile lookup passes HOME, XDG_CONFIG_HOME and GIT_CONFIG_GLOBAL explicitly so that it reads the user's own global config.
- `globalExcludesFile`: A git config read that timed out (exit_code null) is not cached, so the next call asks git again; only completed reads, successful or not, are cached.
- `globalExcludes`: Because runGit's environment hides the user's global git config, checkpoint and restore commands must pass the user's global excludes file explicitly as -c core.excludesFile=<file> so the user's globally ignored files stay out of checkpoints.
- `copyWorktreeIndex`: The temporary checkpoint index starts as a copy of the worktree's own index purely for speed: its stat data lets git add skip hashing every unchanged file.
- `copyWorktreeIndex`: The copied index must keep the original index's atime and mtime: git treats entries as possibly changed relative to the index file's own mtime (racy git), and a newer copy would hide real changes.
- `copyWorktreeIndex`: Failure to copy the worktree's index is deliberately ignored: it is only a speed-up, and read-tree --reset then builds the temporary index from empty with the same result.
- `stageWorktree`: stageWorktree fills a temporary index with the worktree's non-ignored files on top of a given commit; although it starts from a copy of the worktree's own index, read-tree --reset first makes the entries exactly that commit's, so the copy affects speed only.
- `captureCheckpoint`: A turn checkpoint is a commit of the worktree's non-ignored files with HEAD as parent, stored under the turn's checkpoint ref without touching the real index or HEAD; a capture failure is recorded as a session.checkpoint_failed event and never thrown.
- `restorableTurns`: A session's restorable turn is its newest turn that ran, stored its checkpoint, is not rolled back, and was queued after the session's newest session.merged event; these criteria mirror what session.rollback accepts.
- `restorableTurns`: Compaction and reflection turns take no checkpoint, so they are never restorable; a steer injected into a running turn never reaches turn.running, so only turns with a turn.running event count.
- `readTurnDiff`: A turn's diff runs from its checkpoint to the checkpoint of the next later turn that has one; when no later turn has a checkpoint it runs to the worktree's current non-ignored files.
- `restoreCheckpoint`: Restoring a checkpoint makes the worktree files equal the checkpoint tree, deleting files outside it except ignored ones, then moves the detached HEAD to the checkpoint's parent with the index equal to it; it refuses a HEAD on a branch before changing anything.
- `restoreCheckpoint`: Every restore step, even a failed one, clears the cached status reads of the worktree (forgetStatusReads), because any step may have moved files or HEAD that a cached status shows.
- `restoreCheckpoint`: git symbolic-ref -q HEAD exits 1 for a detached HEAD, so exit code 1 is the expected success case for the attached-HEAD check.
- `restoreCheckpoint`: Files outside the checkpoint are listed before read-tree restores the checkpoint's .gitignore, so the current ignore rules decide which untracked files count.
- `restoreCheckpoint`: git check-ignore exits 1 when none of the given files is ignored, so exit code 1 is accepted; files ignored by the checkpoint's own rules are kept rather than deleted.
- `restoreCheckpoint`: HEAD is moved with update-ref --no-deref so that, even if HEAD was put on a branch after the detached-HEAD check, HEAD is detached and no branch ref moves.
- `rollBackConversation`: A conversation rollback marks the target turn and all later turns rolled back; the next input forks the native history at the end of the previous kept turn when the runtime supports it, otherwise it starts a fresh native conversation seeded with the record before the target turn.
- `rollBackConversation`: A turn with a handoff opened a new native conversation, so a native fork point from before any later handoff is not in the current conversation and cannot be used.
- `deleteCheckpoints`: Checkpoint refs live in the source repository (workspace.source), which outlives the linked worktree, so they must be deleted there explicitly when the workspace goes away.
- `rollbackChecks`: The session.rollback checks run twice for a files rollback: once before the git work and again inside the transaction that stores the rollback intent, because state may change in between.
- `rollbackChecks`: Files are restored while no store transaction is open, so a session with rollback_pending refuses a second rollback until the pending one is finished (the daemon completes it on restart).
- `rollbackChecks`: The turn id is embedded in a git revision string, so for safety it is only accepted when it names an existing turn of the same session.
- `rollbackChecks`: An idle native runtime process writes no files, so a rollback may restore files while that idle process is being closed; a session with any other active native turn is refused.
- `rollbackChecks`: An absent session.rollback scope means 'both': the files and the conversation go back to before the turn.
- `prepareRollback`: A files rollback runs git outside the store's transactions: the intent (rollback_pending) is committed first, then files are restored, then the returned handler records session.rolled_back.
- `prepareRollback`: A rollback may only target a turn queued after the session's last merge: a lead's merged direct task is already on the source branch, so commits before the merge are no longer the worktree's base.
- `prepareRollback`: The attached-HEAD and checkpoint-exists checks run before the rollback intent is stored, so a refusal leaves no rollback_pending for recovery to finish.
- `prepareRollback`: rollback_pending is stored before files move and stays when the command fails afterwards, so startup recovery can finish the rollback.
- `prepareRollback`: The finishing handler re-reads the session by id instead of reusing the pending copy, because the idle native process closing meanwhile may have written the session again.

## `src/child-processes.ts`

- `trackChildProcess`: Before killing a tracked child's process group, the current process at that pid must match the recorded pid and microsecond start time; otherwise the pid was reused by another process (even within the same second) and is not killed.
- `sameSecond`: Child-process records written before start times were stored with microsecond precision (no precision: 'microseconds' field) hold start times accurate only to whole seconds, so they are matched by comparing whole seconds.
- `recoverChildProcesses`: A workbench session's merge gate process is recorded under the landing owner key gate-process:session-<session id>:..., so recovery maps that prefix back to the session to emit session.gate_process_reaped.

## `src/code-deps.ts`

- `FileEdge`: A FileEdge's from is a source file and its to is either a file or a whole package directory (when an import names a package without a resolvable file); both are posix paths relative to the measured root.
- `blank`: blank replaces comments (and, unless blankStrings is false, string bodies) with spaces while keeping newlines, so character offsets and line numbers of the blanked text match the original; import line numbers depend on this.
- `measureCodeDeps`: For Cargo, the dependency key (not the target crate's package name) is recorded as the crate alias, because a renamed dependency is referenced in use paths under the key while still pointing at the real crate's directory; workspace = true dependencies resolve through [workspace.dependencies] paths.
- `measureCodeDeps`: A module in the measured dependency graph is a package; a package with more than SPLIT_ABOVE (40) source files is split into the first directory level below its src or lib root, and files outside any package group by their first two directory levels.
- `withoutFoundations`: Foundations are chosen bottom up: a candidate becomes a foundation only once every module it imports is already a foundation, so modules that import each other can never be foundations.
- `reduceCodeDeps`: The root package ('.') is excluded when folding module edges into packages, because it contains everything and folding into it would leave a single-package repository with no main edge list.

## `src/conductor.ts`

- `mainAgentDecided`: Every spawn, interrupt, close or ready action a main agent takes on a session is recorded as a session.main_agent_decided event on that session; these events feed the user's list of decisions made on their behalf and the spawn choices read_state reports.
- `dropReadyAfterEndedTurn`: A session's ready declaration is dropped, and the session told, once a turn after the declaring turn fails or is cancelled, because that later turn's work is not what was declared ready.
- `dropReadyAfterEndedTurn`: Turns ended by the daemon's shutdown (ctx.closing) do not drop a ready declaration, since a shutdown says nothing about the quality of the work.
- `requireTurnSlot`: Spawned sessions with queued turns occupy project turn slots just like running ones; only when the request fits the total limit does requireTurnSlot return which runtimes have reached their per-runtime parallel limit.
- `chooseKindRoute`: When choosing a kind route, the model a session will start on must be computed the same way worktreeSessionChoice picks it (route model, else the project default model for the default runtime, else the runtime's default), then resolved through the runtime's listed models.
- `prepareConductorSpawn`: An explicit runtimes group (best-of-N) must start each session on its own distinct named runtime admitted as a writer, even when the project has a lead fallback runtime that would otherwise replace an unavailable one.
- `conductorMessage`: conductor.message checks the conductor's own access first, then queues the turn through queueInput as the user principal (with origin 'agent'), so the send or steer follows the same path and rules as a user's.
- `conductorAnswer`: A question with no options accepts free text regardless of its other flag; only questions with options and other === false are checked against the option labels.
- `conductorAnswer`: Runtimes split a multi-select answer at the literal separator ", " to map it to their options, so a main agent's multi-select answer is validated by splitting it the same way.
- `conductorAnswer`: The main agent's reason is stored as conductor_reason, not as the approval's denial reason, because runtimes pass a denial reason to the session as the user's own words; the session gets a plain decline.
- `prepareConductorNeedsYou`: conductor.needs_you checks the conductor's access to the project first, then runs the shared needsYou read as a user principal.
- `spawnedSessions`: read_state lists the sessions a caller spawned except those discarded more than a day ago; each carries usage made of the tokens its runtime reported (omitted when unreported), the number of turns it ran and their total wall time in ms, with a still-running turn counted up to now.
- `ownedSessionChanges`: For each open spawned session with owned paths, the changed files are read against the worktree's base commit, committed or not, the same way the session list's change counts read them; the value is null when the read failed or the workspace has no base commit.
- `untoldTurns`: A spawner is told about its spawned session's completed and failed turns in the order they ended; steers delivered into a running turn and turns that ended after the session's stop was requested are not reported.
- `untoldTurns`: Spawner notices go out in order, so any turn before the last one already told was deliberately passed over and is not reported later.
- `NOTICE_HOLD_MS`: News for an idle main agent is held for up to NOTICE_HOLD_MS (30 s), counted from its oldest item, so more items can join one batch.
- `untoldWait`: A spawned session's pending user-decided requests form a wait; each wait is told to the spawner once, and untoldWait also reports whether the spawner already heard of another request of the same wait.
- `News`: News.since is the store timestamp (ms) of the oldest untold line, used to order news and to time the idle hold; told lists the turn_id/approval_id payloads to record as session.spawner_notified.
- `untoldNews`: A spawner hears how each turn of its spawned session ended once per turn and in order, and that the session waits for the user once per wait; turns the user cancelled or stopped produce no notice.
- `untoldNews`: A request the main agent may answer itself is told even inside a wait the main agent already heard of; user-only requests within a told wait are not repeated.
- `ANSWER_IT`: The ANSWER_IT phrase marks a wait notice the main agent may answer; foldWaits detects answerable waits by searching for this exact text, so the two must change together.
- `foldWaits`: When folding wait notices of one session, the answerable flag comes from the latest notice, because a later user-only notice starts a new wait after the earlier requests were settled.
- `tellCaller`: All untold news of a caller's spawned sessions is sent in one message; news the caller cannot take yet waits for it, news held back by daemon shutdown goes out on the next start, and an idle main agent's news waits NOTICE_HOLD_MS from its oldest line for more to join.
- `tellCaller`: The idle hold applies only to a caller that can take a notice now; a caller that cannot proceeds to notifySession so its refusal is recorded (and the caller retried later).
- `tellCaller`: The notification's cause is the newest news item, since that is what reached the caller now; older items were refused earlier.
- `afterSpawnedTurn`: When a session's turn ends, its spawner is told, and the session's own held notices (as a main agent itself) are sent too, since they waited for it to end its turn.
- `tellAnswers`: The user's answers to a main agent's settings proposals are sent at once, without the idle hold, and tellAnswers must run inside a transaction; an answer the session cannot take yet waits as its other news does.
- `retrySpawnerNotices`: retrySpawnerNotices iterates over a copy of the unreached set, because a caller still held is added back to the set while the loop runs.
- `tellSpawners`: On daemon start, tellSpawners sends every spawner notice and settings-proposal answer that had not gone out before the daemon stopped.
- `atLandedCommit`: In git status porcelain v2 with --branch, header records start with '# ' and every other record is a change, so a clean worktree has only header records.
- `prepareConductorState`: conductor.state checks the conductor's project access first, then runs the shared needsYou and projectChanges reads as a user principal.
- `conductorAnswer` (bot): A bot answers only questions, never command requests, and needs a valid source (requireAnswerSource); the settled approval keeps it as bot_answer with the bot id, so the source of the answer stays on record.
- `callersOf`: A spawned session reports to the session that spawned it and to the current session of its owner bot, so the news reaches a bot that rotated to a new session after it spawned the session.
- `turnEndHandlers`: Handlers run after every turn end of every session, not only of spawned ones; each handler decides for itself whether the session concerns it. bot-rotation.ts imports conductor.ts, so conductor.ts reaches its handler through this list.

## `src/context.ts`

- `ControlContext.managedWorkspaceRoots`: managedWorkspaceRoots lists every root whose worktrees and reviews Pantheon manages, with the current workspaceRoot first; it is empty when no workspaceRoot is configured.
- `ControlContext.handles`: The ControlContext maps handles, cancelling and endTurns are keyed by session turn id, not session id.
- `ControlContext.idleConversations`: idleConversations maps the session id of a direct conversation whose live runtime process is waiting for input to the store time (ms) at which it went idle.
- `ControlContext.runtimeStatus`: The latest preflight and quota of each runtime are kept in memory only and are not persisted across daemon restarts.
- `ControlContext.devices`: ctx.devices holds the latest probe of each configured device by device id, in memory only; when the map is absent no device probes are kept at all.
- `ControlContext.toolRelays`: toolRelays maps a session id to the closer of the session tools relay used when that session's runtime runs on a remote device.
- `ControlContext.runtimeChange`: Changes to a runtime's adapter or connection are serialized: runtimeChange runs each change only after every change queued before it.
- `ControlContext.diagnostic`: ctx.diagnostic is the reporting path for failures of background work that no caller awaits; failures with an awaiting caller should propagate instead.
- `sessionAdapter`: A session stays bound to the adapter instance that created its live handles, even if the runtime's adapter is replaced later; only unbound sessions fall back to the current adapter for their runtime.
- `Handler`: Handler takes the generic Command; each handler re-parses its input with its own known schema to get the discriminated input type.
- `Preparers`: A preparer runs its command's git work before the store transaction and returns the Handler that records the result inside the transaction.
- `realTarget`: realTarget resolves existing ancestors of a path too, so a not-yet-created directory cannot escape a scope check by sitting behind a symlinked ancestor.
- `projectFolders`: A project's folders in the managed roots are recognized either by the project's whole id (the naming earlier versions used) or by ending in the first 8 characters of the id; the current root's folders come first.
- `projectAccess`: Entry gates already restrict a personal principal to its query and command lists; projectAccess repeats that check for every project access as defence in depth.
- `usesPantheonTools`: Only conductor, project setup, reviewer and purpose-bound sessions get the Pantheon tools and memory; a session the user opened or imported runs as the bare runtime.
- `folderIdentity`: The cached is-git-folder answer is keyed by the device, inode and file type of the root's real path and of its .git entry, so replacing either invalidates the cache.
- `gitFolderAsync`: gitFolderAsync is true only when the root itself is the top level of a git checkout; a subdirectory inside a checkout is not a git folder.
- `sessionBot`: A session is a bot only while the project's bot record names this session as its session_id; after a rotation or a removal the old session has no bot authority, though its bot_id stays on it.
- `CAPABILITY_ACTIONS`: A command that a bot session may send needs the capability listed for it; a command missing from the table needs none (read_state and write_plan, for example), and a session that carries no bot ignores the table.
- `botToolNames`: A bot's tool list is the main agent tools plus every command in CAPABILITY_ACTIONS, then cut to the commands its capabilities permit, so a tool outside its capabilities is not offered and a call is refused as outside the session role.

## `src/decisions-for-user.ts`

- `decisionsForUser`: decisionsForUser lists the project's decisions made for the user and the commands sessions ran as the user, newest first, starting from the since time (store ms) inclusive; an absent since means from the beginning.
- `decisionsForUser`: For a personal principal, decisions omit input summaries, rules, reasons, questions and answers, because tool input can hold secrets and a stored rule can be a whole command line.
- `decisionsForUser`: Events are processed newest first, so for each approval only the first (latest) event seen counts as the standing decision; earlier events of the same approval are skipped.
- `decisionsForUser`: An approval.resolved event that delivered an answer is ignored; a refusal or a withdrawal (resolved to void) is the latest word and means no decision stands for that approval.
- `decisionsForUser`: A decision counts as the main agent's only when it carries conductor_reason, was decided by a session: principal and has no reason; a decline with a reason is the daemon's, made for a session that went away before delivery.
- `decisionsForUser`: Approval event payloads omit input_summary and command, so details are read from the approvals row, which no longer exists once its session was deleted; fields may then be missing.
- `decisionsForUser`: A main agent's answer is no longer listed once its session (and so the approval row) was deleted.

## `src/dependency-folders.ts`

- `copy`: On an error event, copy resolves only if cp never started; an aborted cp that has a pid keeps writing until it closes, so the promise waits for close before the caller cleans up.
- `remove`: remove must only be called on a folder this copy created; it first makes every folder in it user-writable (chmod -R u+rwx) because copied read-only folders would otherwise block recursive removal.
- `copyDependencyFolders`: Ignored node_modules folders of the source checkout are copied into a clone with symlinks preserved (cp -P), so relative workspace links resolve inside the clone, not the source; a target the clone reaches through a symbolic link is skipped and reported as dependency_folder_skipped.
- `copyDependencyFolders`: git ls-files --ignored --directory lists a node_modules folder that contains tracked files as its individual ignored entries rather than as the folder, so entries anywhere under a node_modules segment are copied too.
- `copyDependencyFolders`: A directory entry is copied as 'folder/.' so cp copies the folder's contents, which also works when the clone already has that folder.
- `copyDependencyFolders`: Copy-on-write cloning (cp -c on macOS APFS, --reflink=auto on Linux) needs a volume that supports it; when it fails, a partial target this copy created is removed and a plain cp -RP copy is tried.
- `copyDependencyFolders`: On a failed copy only a folder this copy created is removed; a folder the clone already had is left in place.

## `src/device-link.ts`

- `deviceTransport`: The device SSH transport uses ServerAliveInterval=15 and ServerAliveCountMax=4 so a device that stops answering ends the connection after about a minute instead of holding it open; BatchMode avoids interactive prompts and ConnectTimeout is 8 s.

## `src/devices.ts`

- `latestProbes`: latestProbes holds only the newest running probe per device id; an older probe that finishes later does not overwrite ctx.devices.
- `DEVICE_PROBE_SCRIPT`: The device probe script prints one key=value per line; because non-interactive SSH leaves the user's tool directories off PATH, it takes the login shell's PATH and adds the usual install directories before looking for runtimes and tools.
- `probeAndKeep`: A device.probed event is written only when a probe changes the device's facts (ignoring checked_at and last_online_at): the event makes readers that listed devices during the probe read again, and the 5-minute refresh of an unchanged device writes nothing.
- `probeAndKeep`: A device.probed event is written only when a probe changes the device's facts (ignoring checked_at and last_online_at), so the periodic 5-minute refresh of an unchanged device writes no event (continuation of the comment on the previous line).
- `sshArguments`: SSH config arguments are split as OpenSSH does: quoted parts join into one word with the quotes removed, and a word starting with # ends the line as a comment.
- `sshConfigHosts`: sshConfigHosts lists only hosts an OpenSSH config names without wildcards or negation, in file order; each takes HostName and User from the first block naming it (OpenSSH first-match rule), Match blocks are ignored, and Include is followed only one level deep.
- `sshConfigHosts`: Relative Include paths in the user's SSH config are resolved against the config file's directory (~/.ssh), as OpenSSH does, with ~/ expanded to the home directory.
- `deviceUnused`: A device cannot be removed, nor its SSH target changed, while any session keeps a non-removed worktree on it, because that worktree's sync reaches it through the configured SSH target.
- `removeDevice`: Removing a device also drops its entry from latestProbes, so a probe still running for it no longer counts as latest and its result is kept out of ctx.devices.
- `deviceHandlers`: The device.save receipt returns without waiting for the device probe; the probe's result appears later in device.list.

## `src/environment-check.ts`

- `checkEvent`: environment.check_started and environment.check_finished events exist so the app's views know to read the environment checks again.
- `finish`: finish ends an environment check row and enqueues removal of its throwaway worktree; it opens no transaction itself, so the caller must call it inside one.
- `checkEnvironment`: A command whose failure is classed as environment (a machine problem that may not repeat) is run exactly once more in the same worktree before its result counts.
- `checkEnvironment`: A failed command that timed out or gave no exit code (exit code 0 or null) is recorded with exit_code -1, so a recorded failure never shows exit code 0.
- `startEnvironmentCheck`: startEnvironmentCheck inserts a running check and registers a throwaway linked worktree at base_ref inside the caller's transaction; the commands run only after that transaction commits, and the given setup command prepares the worktree only when the project has no worktree command of its own.
- `startEnvironmentCheck`: A root that is not a git checkout is not rejected up front: its worktree provisioning fails, which ends the check as failed with reason setup_failed.

## `src/evidence-level.ts`

- `planItemEvidence`: facts.gate is the result of the landed session's last gate run before it landed; it is absent when no gate ran.
- `planItemEvidence`: facts.landed_head is the commit the session had when it landed, taken from the session.merged event's head_sha.
- `planItemEvidence`: facts.writer is the runtime of the session that landed; for a best-of-N group only the session that landed is passed, so reviewer independence is judged against that one runtime.
- `planItemEvidence` uses the newest review for the landed session and source head, matching the source folder when the landing records it. The review badge requires a passing round and at least one active reviewer independent of the writer. A review of another commit leaves this grade intact.

## `src/git-config-cache.ts`

- `RECHECK_INTERVAL_MS`: Within RECHECK_INTERVAL_MS (1000 ms) after a cache check the files are not re-checked, so a repository config changed in that window may still neutralize the old driver list; this one-second staleness is accepted.
- `Entry.paths`: Entry.paths lists every path whose change can alter which repository config git reads or what it contains (.git entries, gitdir, commondir, config files, include targets, discovery candidates).
- `Entry.state`: An absent Entry.state means the files' state is unknown (they changed while git ran), so the next call asks git again.
- `Entry.overrides`: An absent Entry.overrides means this config can never be cached (e.g. non-file origins or untracked includes), so every call runs the plain uncached query.
- `Entry.checked`: Entry.checked is when the cached state last matched the files, measured on the monotonic clock (performance.now ms), not wall time.
- `ConfigMiss.located`: ConfigMiss.located must be given the output of git rev-parse --path-format=absolute --git-dir --git-common-dir --show-toplevel, in that order.
- `ConfigMiss.listed`: ConfigMiss.listed must be given the output of git config --null --show-origin --list; it returns undefined when the output cannot be parsed, meaning the caller must run the plain query.
- `signature`: A directory's signature includes its mode, uid and gid besides device and inode, because git discovery checks search permission on objects and refs directories.
- `signature`: A HEAD file's signature records its symbolic ref text but collapses any detached object name to 'head detached', because discovery only checks that HEAD is a symbolic ref or an object name and only onbranch: conditions read the branch.
- `signature`: A file's signature includes its full content as well as size and ns timestamps, because an in-place rewrite of equal size can keep every timestamp within their resolution.
- `signature`: A path that cannot be read gives no signature, which makes the whole config uncacheable; the error is deliberately not propagated.
- `signature`: Symbolic links (and other non-file, non-directory entries) give no signature and so are not cached, since caching them would require tracking their targets too.
- `repositoryLayout`: repositoryLayout mirrors git's repository discovery from the start directory upward to find gitdir and commondir; ConfigMiss.located then checks that answer against git's own rev-parse output and refuses to cache on any mismatch.
- `repositoryLayout`: Like runGit, repositoryLayout reads a Windows drive path (written by a Windows tool into a .git file or commondir) through the mount WSL gives that drive.
- `repositoryLayout`: For every directory without a .git entry passed during discovery, its HEAD, commondir, objects and refs paths are tracked, because that directory becoming a bare git directory would take over discovery.
- `cachedDriverConfig`: cachedDriverConfig returns { overrides } when the filter and merge driver names to neutralize are known for cwd, undefined when the plain uncached query must run, or a ConfigMiss whose steps learn them from git.
- `cachedDriverConfig`: The include targets learned on the previous miss are snapshotted before git runs, so a change to them during the git run is detected and the cache can be filled from this run.
- `cachedDriverConfig`: Relative file: origins in git config --show-origin output are relative to the repository top level, where git runs.
- `cachedDriverConfig`: Include paths that use ~ or % interpolation, and includeIf conditions other than gitdir, gitdir/i or hasconfig (such as onbranch), are not tracked, so a config using them is never cached.
- `cachedDriverConfig`: Relative include targets are joined to the including file's directory but not normalized, because git resolves '..' after following symbolic links, as lstat does.

## `src/git.ts`

- `runGit`: Every Pantheon-owned git operation goes through runGit and treats writable repository configuration as untrusted: hooks, fsmonitor, gpg programs, filters, merge drivers and external diff/textconv are neutralized, and global/system config is ignored.
- `runGit`: runGit's fourth parameter is the literal true: every call runs git asynchronously, and the required literal keeps that explicit at each call site.
- `runGit`: runGit refuses (sandbox_path_replaced) when the checkout's own .git directory contains a commondir file: an in-place session can write beside the protected .git/config, and a commondir there would point git at configuration it wrote; a main checkout never has one, so GIT_DIR and GIT_COMMON_DIR are pinned to this .git.
- `runGit`: A main checkout's .git never has a commondir file, so runGit pins GIT_DIR and GIT_COMMON_DIR to the checkout's own .git and refuses when a commondir appears there (continuation of the previous line's comment).
- `runGit`: On a WSL drive mount, git runs with core.autocrlf=input, core.checkStat=minimal and core.trustctime=false, because Windows git writes the index with stat data drvfs reports differently and checks files out with CRLF; elsewhere core.autocrlf=false.
- `runGit`: Automatic maintenance and gc are disabled (maintenance.auto=false, gc.auto=0) because they can prune worktrees registered under paths this system cannot see.
- `runGit`: log.showSignature is forced off because a signature check prints gpg output into parsed log formats and would run gpg.program.
- `runGit`: All gpg program settings are forced to /usr/bin/false, because commands that check signatures run these programs and a repository's own configured program would run unsandboxed.
- `runGit`: Driver overrides are passed via GIT_CONFIG_COUNT/GIT_CONFIG_KEY_n/GIT_CONFIG_VALUE_n instead of -c, because -c splits at the first '=' and a driver name containing '=' would be misparsed.
- `runGit`: Neutralized merge drivers are set to /usr/bin/false so a merge that would use one fails and leaves its files as conflicts; filter commands are set empty and filter .required to false.
- `runGit`: A failure to kill the git process group is ignored because the failure reason is already recorded and the child's close event resolves the result with it.
- `runGit`: --literal-pathspecs is a global git option and comes before the subcommand, so the subcommand is the second argument when it is present.
- `runGit`: diff-like subcommands get --no-ext-diff and --no-textconv, but blame gets only --no-textconv because blame does not accept --no-ext-diff.
- `runGit`: Git attributes, including .git/info/attributes, can select arbitrary filter and merge drivers, so runGit neutralizes every configured driver rather than only those attributes currently reference.
- `runGit`: The uncached path first reads only the names of filter and merge driver keys (including from included config) with git config --name-only --get-regexp, then runs the command with every one of them neutralized.
- `runGit`: git config --get-regexp exits 1 when nothing matches, which is fine; any other failure of the driver query must prevent the operation and its result is returned instead.
- `runGit`: The driver config cache is bypassed when the caller sets any GIT_ environment variable other than GIT_INDEX_FILE or GIT_ALTERNATE_OBJECT_DIRECTORIES, because such variables can point git at config the cache does not track.
- `runGit`: Concurrent runGit calls that miss the config cache for the same repository wait for a single probe (tracked in learning) and then re-check the cache, instead of each running the probe.
- `driveLinkedWorktree`: A worktree created by a Windows tool has a .git file naming its gitdir by drive letter, which git in WSL reads as a relative path; driveLinkedWorktree maps it through the WSL drive mount and sets GIT_DIR, GIT_WORK_TREE and GIT_COMMON_DIR explicitly.
- `driveLinkedWorktree`: The mapped gitdir and commondir are resolved with realpath, as git resolves a relative commondir, so config origins match the paths the config cache tracks.
- `INDEX_LOCK_WAITS_MS`: An index.lock conflict is retried after 200, 400 and 800 ms, because the lock is usually held briefly by another git such as an editor's status refresh.
- `retryingIndexLock`: Retrying on an index.lock conflict is safe because git refuses before changing anything when another git holds the index lock, so the attempt can run again unchanged.

## `src/github.ts`

- `detailSchema`: In a pull request's statusCheckRollup, GitHub check runs carry their label in `name` while legacy commit statuses carry it in `context`; the check name shown to the user is name, falling back to context.
- `pullSessions`: A pull request number is unique only within one repository, so a session.pr_created event is matched to a pull request only when its url starts with https://<host>/<owner>/<repo>/pull/ of the project's current remote (compared case-insensitively).
- `githubRun`: gh list, view, create and graphql calls go over the network and get a 60 s timeout; the 3 s timeout used elsewhere is only enough for the local `gh auth status` check.
- `references`: The references cache holds, per project/kind/number, the text of each referenced pull request or issue, read in the prepare phase before the command applies; a null text means gh could not find or read the item.
- `githubReference`: githubReference only reads what prepareGithubReferences cached for the same context and project; prepareGithubReferences must run first, and a reference it did not find (null or missing text) fails the command with invalid_input.
- `githubPullDetail`: GitHub reports an unfinished check's completedAt as the zero time (0001-01-01), which parses to a negative epoch; any time that does not parse to a positive Unix ms value is treated as absent, so such a check has a null duration.
- `preparePullRequest`: Session worktrees normally have a detached HEAD; when HEAD is not on a branch, the session's commits are pushed and the pull request opened under the branch pantheon/<first 8 characters of the session id>.
- `preparePullRequest`: The pull request push clears every configured credential.helper and uses only `gh auth git-credential` (HTTPS) or the ssh agent with BatchMode (SSH), so it never authenticates with a credential helper the repository's own config names and never prompts.

## `src/handoff.ts`

- `HANDOFF_BYTES`: A handoff's kept record entries may take at most 16,000 UTF-8 bytes together, counting 2 bytes of separator per entry; the fixed header line is not counted. (The old comment also mentioned task sections, which no longer exist.)
- `commandText`: A shell tool call's command can be a string or, in Codex raw calls, an argument list; the handoff joins a list with spaces.
- `outputText`: Shell tool output from Codex carries its text in `text`; output from Claude carries it in `content`, which is either a string or an array of blocks whose `text` fields are joined with newlines.
- `entries`: In a handoff record, a turn's user input is placed at the turn's first turn.running event; a turn that never ran is placed at its turn.queued event instead, so the input shows where the agent actually saw it.
- `entries`: The new native conversation a handoff starts receives no image blocks, so a turn's attachments are listed by file path under the user's input.
- `buildHandoff`: A handoff record is cut to the byte budget by fixed rules: entries are kept whole; the latest input, the latest answer and the first input are taken first, then the rest from newest to oldest, skipping any that do not fit. Turns at and after beforeTurnId and all rolled-back turns are left out, and each run of dropped entries is marked.
- `buildHandoff`: Each handoff entry's size counts 2 extra bytes for the blank line (\n\n) that joins it to the previous entry.

## `src/import-candidates.ts`

- `toplevels`: The git toplevel of each folder is cached per folder for the life of the daemon and never invalidated; a folder that later becomes or stops being a repository keeps its old answer until the daemon restarts.
- `importCandidates`: An import candidate counts as a nested repository only when its parent folder's git toplevel is itself another candidate; so fixture repositories inside a project the user works in drop out, while a repository inside an unrelated outer checkout stays a candidate.
- `importableSessions`: A native session whose cwd lies in a git repository nested inside a project root works on that nested repository, not the project's, so it is not offered for import; only sessions whose git toplevel is a project root (or that are outside git) are kept.

## `src/in-place-session.ts`

- `NATIVE_HOME_KEYS`: An in-place session is refused when the project environment sets CLAUDE_CONFIG_DIR or CODEX_HOME, because either key moves the runtime away from the native home that holds the user's own sessions.
- `inPlaceSessionSpec`: An in-place conductor session runs like a session the user opened (user-session mode), with only the Pantheon MCP server added on top.
- `inPlaceSessionSpec`: A session the user opened or imported in place runs as the bare runtime would and gets none of Pantheon's control instructions; only sessions that use Pantheon tools get the commit-in-the-project-folder instruction.
- `session.opened (import)`: An imported in-place session is created in state open with turn_count 0 and no first input, because a new session that already has a native id plus a first input would look interrupted.

## `src/index.ts`

- `projectRangeReviews` projects the latest 50 standalone reviews in insertion order from the project-indexed reviews table. Findings are read on demand with the review ID. The query has the same user-only access boundary as `review.read`.
- `unionInventory`: In an extension inventory, an absent hooks_enabled switch means the runtime did not report it and counts as on; the union of two folders' inventories keeps hooks enabled unless a folder reports them off.
- `ControlOptions.formerWorkspaceRoots`: formerWorkspaceRoots are earlier managed workspace roots: their existing worktrees and reviews are still removed and protected as managed, but no new worktree is ever created there.
- `ControlOptions.discardPersonalKey`: discardPersonalKey permanently removes a personal key whose store row never committed (the command rolled back); revokePersonalKey/restorePersonalKey are the reversible pair used for committed keys.
- `ControlOptions.userConfigDir`: userConfigDir is the directory holding the user's config.json; when it is absent the daemon runs with no user configuration.
- `ControlOptions.turnWallTimeMs`: turnWallTimeMs is the wall-clock limit in milliseconds of a worktree session's turn; when absent it is six hours.
- `ControlOptions.mcpEntry`: mcpEntry is the absolute path of the CLI entry that a session's Pantheon MCP server runs; when absent, the CLI built in this repository is used.
- `ControlOptions.appRoot`: appRoot is the source checkout the running app is built from; when absent it is the checkout this package is built in.
- `ControlOptions.turnSummarizer`: turnSummarizer writes each session's recap after its turns and requests; when it is absent, sessions get no recap.
- `ControlOptions.deviceLink`: deviceLink decides how commands and git reach a device's SSH target (transport argv and git URL); when absent, plain ssh is used.
- `ControlOptions.deviceLink.withSocket`: deviceLink.withSocket returns a transport that forwards the device-side socket to the local daemon socket, plus the socket path the device should use.
- `Control.browser`: Sessions' browser tools are answered by the desktop app's windows through the BrowserRelay, not by a browser the daemon runs.
- `Control constructor`: The managed workspace roots must not lie inside the data directory, but the rule against temporary directories is checked per workspace in registerWorkspace rather than at construction, so a daemon whose data directory is temporary (tests, development) still starts.
- `Control.execute`: When a command fails, every rollback step still runs; a step that throws is sent to diagnostic, and the command's own error is rethrown, carrying the step failures as an AggregateError in its cause when it has no cause yet.
- `execute personalCommand`: A personal-key principal may send only the commands listed for it; personalCommand is checked first, before any other command handling runs.
- `execute origin`: The from_session_id origin session is looked up when the command arrives, before it applies, because the command itself may delete that session.
- `execute browser commands`: browser.open, browser.read, browser.screenshot and browser.result keep no idempotency receipt, because a browser page is live state and a screenshot is large.
- `execute digest`: The idempotency input digest leaves out the principal's expires_at, because a session credential's expiry moves on every call and a retry must hash the same.
- `liveMemoryRead`: memory.get, memory.context, memory.search, memory.related and project.read keep no idempotency receipt, so they never replay an obsolete answer for current memory.
- `recordAsUser`: Live memory reads are not recorded as session.ran_as_user, because they keep no receipt and a retry could not be told apart from a second command.
- `receiptError`: A visual.draw with issues commits the failed visual and its event, and only then is the error raised to the agent; the error is derived from the stored receipt so a retry raises it again.
- `receiptError`: approval.respond and setting.proposal.respond return an error receipt rather than throwing, so that invalidating the approval or failing the proposal commits even though the response is refused; the error is thrown after commit.
- `applyPrepared`: Prepared session commands run their git work before the store transaction, after references and models are read; on a retry that already has a receipt, preparation is skipped and the receipt replays.
- `session.rollback / workspace.prune_stale`: session.rollback and workspace.prune_stale run their git work in a prepare step outside the command's store transaction; a retry with an existing receipt skips that step.
- `repoWrites`: Repository-writing commands are serialized per project through repoWrites, so each git operation sees the index and the idempotency receipt left by the previous one; a failure does not break the chain.
- `execute github references`: Pull requests and issues referenced by a turn command are read with gh (prepareGithubReferences) before the command applies and the turn is built from them; a retry with an existing receipt skips the read.
- `Control.sessionPrincipal`: Session principal lookup for MCP accepts a session without its new runtime handle, because the MCP server initializes during resume, before the runtime returns that handle.
- `Control.refreshRuntimeStatus`: refreshRuntimeStatus re-checks every runtime; a call made while a check is still running shares that check instead of starting another.
- `Control.listDevices`: The device list counts exactly the open sessions that session.list lists, in its order (by project, then as stored); the filter must stay in step with session.list.
- `Control.listDevices`: listDevices makes the same per-project project.read access check that session.list makes, so an expired principal is refused here too.
- `Control.refreshDevices`: refreshDevices probes every configured device again; a call made while a probe is still running shares that probe.
- `Control.start`: After start-up recovery the daemon prefetches worktree reads for the user, so the first session list after a start finds them already read or being read.
- `Control.traceScan`: traceScan scans native transcripts for at most budgetMs milliseconds, emits a 'trace' event with the revision when the index changed, and returns the index's progress, or undefined when there is no trace index.
- `Control.traceScan`: A query's own trace scan may pick up a change before traceScan does, so the trace event is emitted by comparing the index revision with the last announced revision, not with the revision before this scan.
- `Control.shutdown`: Shutdown waits (polling every 10 ms) while ctx.busy, so a session start in progress installs its handle before turns are stopped and storage closes.

## `src/landing-diff.ts`

- `GENERATED`: Lockfiles are deliberately not treated as generated noise in landing diffs, because a lockfile change can change what gets installed; only dist/ output and .min.js/.min.css files are.
- `markNoise`: Committed build output is marked as generated noise only when other files change too; when a change touches only generated files, that output is the change itself and is shown normally.
- `markNoise`: A hunk counts as whitespace noise only when it differs in indentation and blank lines (outside whitespace-sensitive files); splitting or joining a line, or changing space inside a line, can change what runs and is not noise.
- `LISTING`: Landing diffs run git diff --raw --numstat -z -p --no-color --src-prefix=a/ --dst-prefix=b/: --raw gives each file status, -z keeps paths unquoted, both lists come in patch order followed by a NUL and the patch, and the explicit flags keep output fixed whatever color.ui, diff.noprefix or diff.mnemonicPrefix the project config sets.
- `splitListing`: splitListing returns an undefined patch when the git output ends inside the file listing (e.g. it was cut off by the output bound), which callers treat as having no patch.
- `splitListing`: In diff --raw --numstat -z output neither list has an empty field, so the first empty field (two consecutive NULs) is the separator before the patch.
- `listedFiles`: In git's --numstat -z output a rename's entry has an empty path field and is followed by two NUL-separated fields, the old path and the new path.
- `unquoted`: Git C-quotes unusual paths in patch headers; with core.quotePath=false a quoted name keeps raw UTF-8 bytes beside its octal and letter escapes, so unquoting must work byte by byte and decode the result as UTF-8.
- `patchPath`: Git ends a ---/+++ patch path that contains a space with a trailing tab, which must be stripped before the path is used.
- `landingResult`: A null patch passed to landingResult means the patch was truncated (over its bound): the result is marked truncated and has no hunks.
- `SYNC_BOUND`: Landing diff reads are bounded like a synchronous runGit: 64 MiB of output (spawnSync's buffer as runGit sets it) and 120,000 ms (its default time limit).
- `rangeDiffWithSyncBounds`: rangeDiffWithSyncBounds reads the committed change from_sha..to_sha split into numbered hunks, within the bounds of a synchronous runGit; output past those bounds fails the read instead of being truncated silently.
- `rangeDiffWithSyncBounds`: The listing and the patch are read in one git run with a buffer of 2*64 MiB+1 and each part is then checked against 64 MiB separately, so each keeps the bound it had when it was a git run of its own.
- `sessionRangeAsync`: A workbench session's committed range is its recorded merge range once merged, else its base commit to its worktree HEAD; the heads map caches each worktree's HEAD read for the duration of one request only.
- `sessionGoal`: A session's goal text is its title plus the first 2000 characters of each user turn queued since its last landing (excluding notice, tracker and rolled-back turns), keeping the first and the latest four when there are more than five; if none is left, its first turn is used.

## `src/landing.ts`

- `LandingOwner.key`: A landing owner's key names its landing lease, its landing refs and its gate processes, so it must be unique per landing and stable across retries of the same landing.
- `LandingOwner.progress`: LandingOwner.progress carries the progress an earlier run of the same landing saved (saved) and the callback where this run saves its own, so an interrupted landing resumes instead of starting over.
- `LandingOwner.beforeLand`: beforeLand is called after the candidate passed the gate and before the source branch moves; a workflow approval uses it to hold the gated candidate.
- `LandingOwner.allowedGateFiles`: allowedGateFiles maps each protected file the user let an earlier landing change to its '<mode> <blob id>'; a landing that changes exactly those files to exactly those blobs needs no new permission.
- `LandingOwner.squashedTip`: squashedTip is a commit of the candidate whose changes already landed squashed; a rebase replays only the commits after it.
- `gateArgv`: gateArgv's JSON form (argv arrays, or {argv, skippable:true} for skippable commands) is what a landing saves and later compares, so changing the format makes saved gate results stop matching.
- `gateKey`: A saved gate result is reused only while its key matches: the gate argv, each command's timeout, and a hash of the project env and the workflow's gate runner; changing any of them reruns the gate.
- `gateCommands`: A session's gate is the gate of the project root its workspace delivers into (the workspace's source folder), not of the clone or worktree it runs in; a workspace without a source has no gate.
- `failureClass`: A gate run that timed out, could not start (no exit code, with an error) or was killed by a signal is classed as an environment failure, a fault of the machine; any other non-zero exit is a code failure.
- `GATE_SLOTS`: One daemon runs at most 2 gate commands at once, across all sources and all kinds of check.
- `inGateSlot`: inGateSlot returns undefined when the daemon closed or the run was cancelled while it waited for a gate slot (checked every 50 ms); the run then never starts.
- `inGateSlot`: A freed gate slot passes directly to the first waiter without decrementing the running count, so waiters are served in arrival order and a free slot (running below the limit) always means nobody is waiting.
- `runGateCommand`: runGateCommand returns undefined when the command was stopped while it waited for a gate slot; it never ran.
- `runGateCommand`: The project (and its env) is read only once the gate slot is held, because the user can change the project while the command waits.
- `runGateCommand`: Gate commands run with the environment a session the user opened gets (project env plus the allowlisted native environment), outside any Pantheon sandbox.
- `runGateCommand`: Gate commands set pnpm_config_verify_deps_before_run=false because gates verify a candidate as it is and must not install dependencies.
- `afterSourceLandings`: Landings into the same source repository are serialized per daemon, each starting after the previous one ends (whether it failed or not), because two landings that read the same source HEAD would race its ref update.
- `gitOperationInProgress`: While a cherry-pick or revert sequence is between steps, git has already removed CHERRY_PICK_HEAD/REVERT_HEAD after committing the resolved step, so the operation is detected from the first command of .git/sequencer/todo.
- `AGENT_CONFIGURATION`: AGENT_CONFIGURATION (.claude, .codex, .mcp.json) is the agent configuration a session cannot write in its worktree and must stay identical to the list in protection.ts (and remote-workspace.ts).
- `changedPaths`: In git diff --name-status -z output, a rename or copy (status R or C) is followed by two path fields, the old path and then the new one; both count as changed.
- `changedTracked`: Changed tracked files of a gate candidate are found with a fresh index built from the commit (GIT_INDEX_FILE), because index flags such as skip-worktree that a gate command set would otherwise hide changes.
- `gateFiles`: The files a gate names are found by reading every gate argv argument whole and also split into words (and the value after '=' in each word), keeping those that are files in one of the given commits; such files are protected from change without the user's permission.
- `gateFiles`: Each gate argument is also taken unstripped and unsplit, because the gate passes it without a shell and a file name may contain spaces or quotes.
- `changedGateFiles`: Among a landing's changed files, those the gate names and those in the root's protected paths may land only with the user's explicit permission.
- `blobIds`: blobIds maps each file to '<mode> <blob id>' at the commit, and to the empty string when the commit does not hold the file.
- `blobIds`: Protected gate files are compared by mode as well as blob id, because a script made executable runs differently with the same contents.
- `sourceGitEnv`: Landing pins the source's git dir, common dir and work tree in the environment so a commondir file a session writes later cannot point landing's git at configuration the session controls; it returns undefined when the source already has such a file git itself never makes.
- `sourceGitEnv`: Landing's git runs with GIT_ALLOW_PROTOCOL=file so only local transport is allowed and no rewritten remote URL can reach ssh or a helper command.
- `sourceCommitter`: Landing reads the user's committer identity (user.name, user.email) with git run in the user's whole environment, not through userGit's environment allowlist, because identity can come from GIT_CONFIG_GLOBAL or XDG_CONFIG_HOME, which that allowlist drops.
- `gateTemporary`: Gate clones are made under <workspaceRoot>/.gates (mode 0700) rather than the system temporary directory, because candidate tests may create managed workspaces, which refuse temporary directories.
- `cloneCandidate`: A gate candidate is a fresh clone of the repository checked out detached at the commit, with the source's dependency folders made available; cloneCandidate returns undefined when the landing was stopped.
- `cloneCandidate`: A local --no-hardlinks clone copies object files one by one, and a temporary object another git process writes meanwhile can vanish first; a clone failing with 'failed to copy file' is therefore removed and retried once.
- `runChecked`: A gate command that changes tracked files of the candidate fails as a code failure; runChecked returns undefined when the landing was stopped.
- `runChecked`: A gate command must leave the candidate's tracked files unchanged, because later commands would otherwise check a different tree than the commit that lands.
- `checkGates`: checkGates runs the gate on the commit in a fresh clone of the workspace and returns undefined when it stopped early (daemon closing or landing cancelled).
- `checkGates`: A passed or skipped gate step from the session worktree is carried over rather than rerun only when checking in the session's own worktree, because a fresh clone lacks the ignored outputs that earlier steps produced.
- `checkGates`: A gate command that failed because of the machine (environment failure) is run once more on the same candidate, as is any failure when the workflow's gate_on_fail is retry, since such failures may not repeat.
- `checkGates`: After a gate check the workspace's cached worktree reads are forgotten, because a status read from before the session's last commit would show the new result as stale.
- `realpathOr`: Gate baselines are keyed by the root's real path with links resolved; when the root no longer exists, the path is used as given.
- `BASELINE_RECORDS`: A landing compares its gate test counts only with the newest 50 gate baseline records for the same root and branch; a gate that none of those landings ran has no baseline and cannot block for dropped tests.
- `recordGateBaseline`: recordGateBaseline must run in the same store transaction that records a landing onto the branch of the repository at root; it stores the results of the gates enabled at that time, which later landings onto that branch compare with.
- `droppedTests`: A landing is blocked (tests_dropped, with both counts) when a gate passed fewer tests or skipped more than the same gate at the newest earlier landing onto the branch that ran it; there is no block when either side lacks test counts. Gates with the same name are paired by their order among gates of that name.
- `landWorkspace`: Landing refuses a worktree with an interrupted rebase (rebase_interrupted) by checking the git dir's rebase markers, because a rebase stopped partway leaves HEAD on a partial commit and git status does not report it.
- `landWorkspace`: The check that the source still has the workspace's source_branch checked out (else target_branch_changed) runs before any rebase, because a rebase onto another branch's commits would rewrite the session worktree.
- `landWorkspace fetchBase`: Fetching a commit into the worktree without a destination ref brings its objects and writes no ref; a ref under refs/pantheon/landing-base/ is written only when one is passed.
- `landWorkspace`: When there are gate commands, a session whose commits are not on top of the moved source HEAD is rebased onto it first, because the gate must check exactly what will land.
- `landWorkspace`: Changed paths, agent configuration and protected gate files are checked before any rebase, because the rebase would already write those files into the session worktree.
- `landWorkspace`: When rebasing a candidate part of which already landed squashed, changed files are computed from squashedTip, since the rebase lands only the changes after the squashed commit.
- `landWorkspace`: The gate runs the candidate's own files, so a landing that changes files the gate names or protected paths stops with gate_files_changed and waits for the user's permission.
- `landWorkspace`: A landing that needs a rebase refuses candidates containing merge commits (merge_commits), because a rebase replays a merge's parents and drops the changes made in the merge itself.
- `landWorkspace`: Landing rebases pass --no-update-refs because repository configuration may enable rebase.updateRefs, which would move other branches.
- `landWorkspace`: When a landing rebase stops without reported conflicts (it can stop partway, e.g. on an untracked file a commit adds, or refuse to start), landing runs rebase --abort tolerating failure, since a rebase that never started has nothing to abort, and then fails with git's error.
- `landWorkspace`: After a landing rebase the workspace's base_sha is set to the commit it was rebased onto, so the session's own change is measured from there.
- `landWorkspace`: A resumed landing skips the gate only when its saved progress is for the same candidate commit and the same gateKey (argv, timeouts, env and runner).
- `landWorkspace`: The user's permission to change protected gate files outlasts a failed gate: the gate_failed result carries allowed_gate_files for those files exactly as they are, so a retry of the same files needs no new permission.
- `landWorkspace`: allowed_gate_files are read at the gated candidate commit, not the original one, because a rebase earlier in the landing may have rewritten it.
- `landWorkspace`: The dropped-tests check of a landing resumed after a restart compares the gate results its earlier run saved, since this run did not gate again.
- `landWorkspace`: After a fast-forward the source HEAD is the candidate itself, so a rerun of the same landing on the same branch keeps the saved from_sha as the landing's parent instead of reading HEAD.
- `landWorkspace`: A crash can leave git ahead of the saved landing receipt: if the source HEAD already contains the candidate, the landing is reported as landed rather than retried.
- `botGateFiles`: A landing or merge that a bot started also holds, as gate_files_changed, the changed package manifest of the package manager or build tool that the first word of a gate command names (package.json for pnpm, npm, yarn and bun; Makefile for make; justfile for just) and every test file the range deletes (a path with a tests segment, or .test. or .spec. in its name). gateFiles cannot see these because a gate command names pnpm test and not package.json, and a bot could weaken the gate through them. Lock files are not listed.

## `src/local-command.ts`

- `KILL_GRACE_MS`: After its deadline a local command gets SIGTERM and then 1000 ms before SIGKILL, so a command that traps SIGTERM cannot outlive the deadline by more than a second.
- `MAX_OUTPUT`: MAX_OUTPUT is 1024*1024 characters (not bytes) per stream, matching how execFile's default maxBuffer counts them.
- `localCommand`: Local commands are spawned detached so each leads its own process group; signals go to the whole group so descendants are stopped with the command.
- `localCommand stop`: Stopping a local command (deadline or output overflow) resolves the result immediately and ignores any output that arrives afterwards, while SIGTERM and the delayed SIGKILL still go to its process group.

## `src/main-agent-command.ts`

- `PLAIN_WORD`: A gate command is delegable only if every argv word matches [A-Za-z0-9@%+:,./_-]+, i.e. words Bash neither splits nor rewrites, so the shell command a main agent runs executes exactly like the gate's argv.
- `delegableCommand`: A main agent may decide a shell command only when it is one of the project's gate commands word for word, or `pnpm|npm test` / `pnpm|npm run <script>` for a script the worktree's package.json declares; what that gate or script then runs is treated as the project's own code, as when the gate runs at landing.
- `delegableCommand`: package.json is opened once with O_NOFOLLOW and O_NONBLOCK and then fstat'ed and read through that descriptor, so a symlink or FIFO cannot be swapped in and the file checked is the file read.
- `delegableCommand`: A package.json that is not a regular file or is over 1,000,000 bytes is treated as declaring no scripts, since no real manifest is that large and reading it would hold up every request.
- `delegableCommand`: The session controls its own package.json and may remove, replace or corrupt it; any filesystem error or JSON syntax error means its scripts are unknown and the command is not delegable, while other errors still throw.

## `src/mcp-status.ts`

- `sessionMcpServers`: A session's MCP server list comes only from stored events: the servers and statuses reported by its newest agent.session.started, else the names in its newest agent.extensions.applied with state unknown; the live runtime is not queried.
- `callMcpTool visibility`: An MCP tool without a visibility field is treated as visible to both model and app, which is the MCP spec's default; only tools whose visibility includes app may be called from an interface.

## `src/memory-access.ts`

- `sources`: A project's memory source signature hashes only authoritative sources (the project brief); delivery acknowledgements, page writes and inbox consumption must stay out of it, or routine activity would make every stored report stale.
- `sources`: The memory source object keeps empty `tasks` and `experiences` arrays only so the hash, and therefore the source_signature stored on existing reports, stays the same; removing the keys would invalidate every stored report.
- `expired`: A memory record is expired when its expires_at (Unix ms) has passed, or when it is an agent_reported note that no session has used for 90 days (NOTE_IDLE_MS, measured from last_used_at, else created_at).
- `expired`: Agent notes tagged handoff or imported never expire from idleness; they stay as long as their source (the handoff or the imported file) does.
- `expired`: A memory note that has an `origin` is a plan decision that was stored as a note only because the decision budget was full; it is still a decision of the plan and never expires from idleness.
- `sourceSignature`: Only live decisions without an `origin` enter a project's source signature; a decision Pantheon wrote from a plan must not make the project's reports stale.
- `current`: current() is the single lifecycle gate for memory reads: every read must filter records through it, which drops records that are not alive, whose source_signature no longer matches, or whose dependencies (transitively, cycles rejected) are not current.
- `current`: The optional `known` argument of current() is the project's sourceSignature and may be passed only when the caller computed it after the last memory write; a stale value would accept or reject the wrong records.
- `memoryItemBytes`: memoryItemBytes is the UTF-8 byte size of the record serialized as a MemoryItem, including JSON escaping of its text; for indexed bodies it is computed in SQL from memory_search without opening the artifact file, and a missing body file counts as 0.
- `taskScope`: A memory task scope is identified only by lead_session_id, task id and generation (defaulting to 1); other task fields on the session do not narrow the scope.

## `src/memory-catalog.ts`

- `indexMemory`: Each memory_search FTS row is stored at the rowid of its memory_records row; the `id` column is UNINDEXED, so checking whether a record is indexed is a rowid lookup (f.rowid = r.rowid AND f.id = r.id), not an id search.
- `indexMemory`: Search rows written by older versions may sit at another record's rowid, so the index is aligned once per store (alignMemoryIndex) before the first write; indexing then deletes whatever row sits at the record's rowid and inserts the new text there.
- `alignMemoryIndex`: Older versions wrote memory_search rows with their own rowids; alignMemoryIndex rewrites the whole index so each row sits at its record's rowid, keeping the indexed text and doing nothing when no row is misplaced.
- `alignMemoryIndex`: When aligning the search index, a row already at its record's rowid holds the newest text for that id; rows are ordered so aligned ones come last and win over older duplicates.
- `settledIndexes`: A store is marked settled when a backfill pass found no record missing a search row; backfill then does nothing until the next memory write clears the mark, and the next pass starts again from the first record.
- `backfillMemoryIndex`: backfillMemoryIndex indexes at most `limit` (default 16) records lacking a search row per call; records not yet indexed are not hidden but shown as pending until a later call reaches them.
- `backfillMemoryIndex`: The backfill cursor advances past every record it tried, including ones whose artifact is corrupt, so a corrupt artifact cannot block later records; skipped ones are retried after the next memory write resets the pass.
- `matches`: Memory ranking and directory browsing read only the SQL search index (memory_search); no artifact body file is opened for them.
- `memory_tool`: The memory_tool flag shown per session must match the sessions a turn actually delivers memory to: sessions that use Pantheon tools, are not conductors, and whose purpose tool list (if any) includes memory.context; change both together.
- `memory graph sourceOnly`: In the memory graph, sources (and tags) hang off memories, so a filter with an empty memory-kind list (source-only) still walks every memory to find their sources but draws no memory node, and draws no tags.

## `src/memory.ts`

- `changed`: The memory.changed event (with the new epoch) is the durable notification that the UI and running sessions rely on to learn project memory changed; there is no separate notification channel.
- `archive`: Archiving a memory record leaves its historical text in the local search index; correctness comes from every retrieval passing records through the lifecycle gate (current), not from removing index rows.
- `sweep`: sweep only materializes expiry and cascading invalidation as archived state; read correctness never depends on it running, because reads apply the lifecycle gate themselves. It returns the source signature and current records it read only when it archived nothing, else undefined.
- `assertDecisionBudget`: Confirmed decisions must together fit DECISION_BUDGET bytes, the default context budget; exceeding it throws memory_budget_exceeded inside the command transaction, which rolls the command back.
- `activate`: Activating a memory entry written from a plan (one with an origin) skips the decision budget check, because the plan already checked the budget before choosing the entry's kind and the plan write must not fail.
- `propose`: An agent-reported report or note becomes current immediately on proposal; only decisions stay drafts until the user confirms them.
- `memoryPreparers`: When a session proposes memory with a file reference, the HEAD commit of the project's first root is read in the async prepare phase, before the store transaction, and passed to the handler as the verified commit.
- `prepareMemoryDelivery`: A purpose-bound session whose tool list lacks memory.context (such as a baseline or trace diagnosis session) gets no memory packet; sessions without a purpose tool list do.
- `prepareMemoryDelivery`: Memory delivery returns early when the session never had a delivery and the project has no memory epoch, to avoid the task-graph scan on every turn of a project without memory.
- `prepareMemoryDelivery`: A native session keeps a delivered memory packet in its context until it compacts, so the packet is not sent again when its signature matches the last delivery and no agent.context.compacted event came after the last memory.delivered event.
- `memory delivery acknowledgement`: When a later turn's memory packet was prepared meanwhile, an earlier turn's acknowledgement records its packet as delivered only if the later one has not been acknowledged yet; a prepared packet replaces the delivered one only once acknowledged.
- `memoryFiles`: Claude Code names a folder's native memory directory after the folder's absolute path with every non-alphanumeric character replaced by a dash.
- `memoryFiles`: Sessions that do not run in the user's folder keep Claude's native memory in Pantheon's own native state, under <data dir>/native-sessions/<project id>/claude/projects/<folder>/memory, which is also scanned for memory files.
- `syncMemoryFiles`: Instruction and native memory files are imported as notes that become current at once (tagged imported); when a file disappears, its current imported note is archived as retracted.
- `syncMemoryFiles`: A memory file whose content hash equals its latest imported version is skipped even if the user archived that note, so a user's archive is not undone until the file actually changes.
- `tickMemory`: Memory maintenance (tickMemory) is durable, bounded and fully local: it runs no model, makes no network call and depends on no external memory service.
- `tickMemory`: sweep returns its signature inputs only when it archived nothing; an archive changes the signature, so enqueue must then compute it again.
- `tickMemory`: tickMemory runs at most one memory job per tick; a running job holds a 30 s lease (lease_until), and a job whose lease has passed, e.g. after a crash, can be claimed again.

## `src/merge-preview.ts`

- `mergeBase`: mergeBase returns undefined when the two commits share no history, which git signals as exit code 1 with empty output; any other failure throws workspace_read_failed.

## `src/native-liveness.ts`

- `NativeLivenessInput.claudeHome`: Claude keeps one sessions/<pid>.json record per running process under its configuration directory, holding pid, procStart and sessionId; this is how a native session held outside Pantheon is detected.
- `startMicros`: Process start times are compared in microseconds; Claude's procStart may be Linux clock ticks since boot, a number or numeric string of seconds, milliseconds or microseconds (told apart by magnitude: >=1e14 us, >=1e11 ms, else s), or a date string.
- `startMicros`: Claude on Linux writes procStart as the /proc starttime, a string of clock ticks since boot, which must be converted with the boot time rather than read as an epoch value.
- `startMicros`: Claude can write procStart as a ctime-style date (e.g. 'Mon Nov 3 10:00:00 2026') in UTC with no zone; ' UTC' is appended before parsing because Date.parse would read it as local time.
- `nativeSessionHolder`: Claude's sessions/*.json process records are undocumented, so a record that does not parse is skipped rather than failing; Codex keeps no known process record, so for Codex the holder state is always unknown.
- `nativeSessionHolder`: A Claude process record holds its session only if the live process with that pid started within one second (1,000,000 us) of the recorded start time; a larger gap means the pid was reused by a later process.

## `src/native-session.ts`

- `inheritedEnvAllowlist`: inheritedEnvAllowlist lists the daemon environment variables passed to a session the user opened, so it sees the environment the bare runtime would get when started from a shell (minus the denylist).
- `inheritedEnvAllowlist`: A daemon variable that the project also sets in project.env is not inherited, because an inherited value would override the project's value; only names on NATIVE_ENV_ALLOWLIST may be inherited despite a project value.
- `sessionExtensions`: A session the user opened inherits user-level MCP servers, skills and account connectors exactly as the user's own configuration loads them; every other session gets only the user-level extensions the project explicitly enabled (enabled_user_* lists default to empty).
- `managedSessionSpec`: managedSessionSpec persists the chosen native history store (native_state_dir, native_title) on the session before launch; sessions that already have a native id or fork from before managed stores existed (legacy) keep native_state_dir undefined so they continue in their original provider store.
- `managedSessionSpec`: An in-place session (working in the user's own folder) gets no managed native_state_dir and no native_title, so it continues the user's own native session in the provider home under the user's own title.
- `managedSessionSpec`: A session the user opened (spec.user_session) starts in the provider home rather than a managed native-sessions directory, so the runtime CLI's own resume command can find it.
- `managedSessionSpec`: The native-sessions root and the session's native_state_dir are added as read/write-denied entries only when the spec already has a sandbox; a sandbox grants native tool capabilities, so history isolation must never create a sandbox for a deliberately tool-free session.

## `src/needs-you-item.ts`

- `MERGE_STUCK_MS`: A running merge counts as stuck after 30 minutes without a merge_started/gate_started/gate_checked event; the long threshold is safe because each gate command has its own timeout, so a merge that is still progressing emits events well within it.
- `SessionAttention`: The SessionAttention reasons (merge_stuck, workspace_reconciling, stop_unconfirmed, usage_limit_reached, session_turn_stalled, background_task_long) are all emitted as Needs You items of kind session.failed and are told apart only by their reason field.
- `executed`: A steer turn that was delivered into a running turn, or refused by it, never runs as a turn of its own, so a steer counts as executed only if it has its own turn.running event; every other turn kind counts as executed.
- `lostRequestOpen`: A request voided because its session was lost stays listed in Needs You until the session executes a non-queued, non-cancelled turn after the turn that raised it (or the session is archived or has an outcome).

## `src/needs-you-sessions.ts`

- `sessionItems`: Items for merge_stuck, workspace_reconciling and stop_unconfirmed carry no actions: session.resolve resolves a reconciling session, not a workspace whose setup was interrupted, so it must not be offered for these items.
- `sessionItems`: For a reconciling session without a stored process_identity, session.resolve is shown disabled with termination_unconfirmed, because without that identity the daemon can never confirm the old process ended; session.discard is offered instead when allowed.

## `src/needs-you-settings.ts`

- `settingAfter`: settingAfter reshapes a proposal's input into the same field layout that the proposal's before value uses (gate fields without root, session_defaults wrapper, overrides), so before and after can be compared field by field.

## `src/needs-you.ts`

- `needsYou`: For a personal principal, needsYou strips binding.input_summary, binding.rule, background, and a gate setting's before/after from every item, because tool input can hold secrets and a rule, gate or background command can be a whole command line.

## `src/non-writer-audit.ts`

- `WriteSnapshot.worktree`: WriteSnapshot.worktree is set only for a writer session running without verified isolation (isolation waived on a linked worktree); in that case roots hold the source checkout, not the worktree, and the audit looks for writes outside the worktree. When worktree is absent the snapshot belongs to a read-only (non-writer) session.
- `worktreeState`: The write audit detects changes only from git status per root plus a stat fingerprint (size, mtime, ctime, inode) of each changed path; it never reads file contents.
- `worktreeState`: In git status --porcelain=v1 -z output, a rename or copy entry (R or C code) is followed by a separate NUL-terminated field holding the source path, which must be consumed as part of the same entry.
- `startWriteAudit`: The write-audit baseline is stored durably as a session.write_snapshot event so that a session reconciled after a daemon restart can still be audited against it.
- `startWriteAudit`: A read-only session's write snapshot covers only the project roots that are git folders; protected entries outside the project need no snapshot because the runtime sandbox already keeps them unwritable.
- `finishWriteAudit`: The write audit compares tracked files against the baseline and also scans the session's persisted tool trace, so a write tool call is reported even when the file change it made was later undone.
- `finishWriteAudit`: Older baselines stored as hashes (HashedSnapshot, no longer produced) also covered protected entries and cannot be retaken now, so for them the audit checks only the tool trace, not file state.
- `withReconciledState`: The git status a reconciled close audits against is read asynchronously before the synchronous store transaction that closes the session, and handed to the handler, because git cannot run inside the transaction.
- `reconciledStates`: reconciledStates reads the tracked state for each session's audit roots before the transaction that closes those sessions, for the same reason: the audit's git reads cannot run inside the store transaction.
- `finishReconciledWriteAudit`: finishReconciledWriteAudit runs inside the caller's transaction and compares against a WrittenState read before that transaction began, never reading git itself.

## `src/personal-keys.ts`

- `personal.key.create`: The personal key's token file and daemon principal are created outside the store transaction, so the handler registers a rollback that discards them if the transaction fails.

## `src/personal-scope.ts`

- `PERSONAL_QUERIES`: A personal principal may make the PERSONAL_QUERIES for every project; personal scope is limited by method, not by project.
- `personalCalled`: personalCalled writes the personal.called event without opening a transaction; the caller must already be inside the transaction of the command it records.

## `src/process.ts`

- `confirmTermination`: Stored process identities may hold start times with only whole-second precision (from ps), so PID reuse is proven only when the start times differ at whole-second granularity; subsecond differences do not count.
- `confirmTermination`: Native runtime processes lead their own process group, and children that outlive the leader keep its pid as their group id, so termination is confirmed only when signalling the group (kill -pid, 0) returns ESRCH (non-Windows).

## `src/progress.ts`

- `QUIET_MS`: A running turn with no progress event and no open tool call for QUIET_MS (2 minutes) is shown as quiet on the board; quiet is a display state only, distinct from stalled.
- `HUNG_CALL_MS`: A background task running for HUNG_CALL_MS is reported once in Needs You. It is 30 minutes, not STALL_MS, because builds, test runs and servers sent to the background are meant to outlast STALL_MS, and the runtimes themselves catch a background task blocked on a prompt sooner.
- `PROGRESS_KINDS`: turn.running is included in PROGRESS_KINDS so that a new turn's quiet/stall window is measured from that turn's start, not from progress of an earlier turn.
- `TurnActivity.acted_at`: TurnActivity.acted_at is the created_at of the turn's newest PROGRESS_KINDS event, or the turn's start time when it has none yet.
- `TurnActivity.background`: TurnActivity.background is set when the session has running background tasks; these keep a Claude turn open while it emits no events, so such a turn is not judged stalled for lack of progress.
- `TurnActivity.completed`: TurnActivity.completed lists the turn's completed tool calls in order; an entry's call is the agent.tool.started payload and is absent when no start event was recorded for that tool_call_id.
- `turnActivity`: turnActivity reads the session's events after the turn started, but agent.* events carry their turn_id and are skipped unless they belong to this turn, because a later queued turn's events can follow in the same session stream.
- `stalled`: A turn waiting on a pending permission request is never stalled, since it waits for the user, and the time the user answers a permission request restarts both the hung-call and the stall window.
- `backgroundTasks`: backgroundTasks returns no tasks once the session's process has restarted or exited, so background tasks of a previous process never count as running.

## `src/project-brief-prose.ts`

- `asked`: asked records, in memory per ControlContext, every brief (principal, project, since, items key) a summarizer call was started for, so each brief's prose is requested at most once per daemon run even if the call fails.
- `writeBriefProse`: When the summarizer's reply arrives, the prose is stored only if the user's seen cursor still equals the brief's since; if the user marked the brief read while the model was writing, the prose is discarded.

## `src/project-brief.ts`

- `SeenCursor.prose`: SeenCursor.prose is the side model's paragraph for the brief that started after prose.since and whose items hashed to prose.items_key; it is valid only while the brief still has that since and items key.
- `proseItems`: The brief's decided item is excluded from the prose items and from briefItemsKey because its count changes with every approval a lead gives, which would otherwise invalidate the paragraph constantly.
- `projectBrief`: store.kindEventsSince includes events at its bound, and the brief covers only what happened strictly after the cursor, so callers pass after + 1 (the same applies to landedSince).

## `src/project-facts.ts`

- `projectRead`: projectRead is a pure read projection: it must never schedule work, dispatch anything or change acceptance state, because sessions call it as their project_read tool.
- `projectRead`: Any principal other than the user (sessions, conductor, planner) sees only which project environment variables are set; projectRead blanks every value to an empty string, since values can be secrets.

## `src/project-intro.ts`

- `WalkedCommit.changes`: WalkedCommit.changes holds one list of changed files per parent, in parent order; a root commit has a single list, diffed against nothing.
- `directoryCommits`: directoryCommits reproduces the count of git rev-list --count --since for a directory pathspec, including history simplification: at a commit it follows only the first parent the commit leaves the directory unchanged against, and counts the commit only when no parent leaves the directory unchanged.
- `directoryCommits`: Like git's --since, a commit older than the cutoff stops the walk along that line of history instead of being skipped while its parents are still walked.
- `measureRoot`: In the git log -z --format=%x1e... --name-only output, each record is the header followed by NUL-separated changed files, and the first file name starts after a newline that must be stripped.
- `measureRoot`: git log with --diff-merges=first-parent lists a merge's files only against its first parent, so for merges inside the 30-day window measureRoot runs git diff-tree against each later parent to get the per-parent change lists that the directory history simplification needs.

## `src/project-landings.ts`

- `recordEndSequence`: Each landing record stores end_sequence, the event cursor at the time it was written, because ended_at timestamps alone cannot separate a landing attempt that ends and the next that starts in the same millisecond.
- `recordSessionLanding`: recordSessionLanding must be called inside the merge receipt transaction and before the session.merged event is written, since that event starts the next landing interval and the function uses the latest session.merged sequence as its cutoff.

## `src/delivery-contract.ts`

- A positive signed version is required when the user offers the work to a named writer. The offer is confirmation-only.

## `src/delivery-handoff.ts` and `src/delivery-handoff-state.ts`

- An offer binds one project, delivery, runtime, session, branch, repository and workspace directory identities, workspace ownership epoch, configured model/account, signed criteria, source and target commits, and the particular rejection when requesting a fix. Assignment and the last check before native send verify these bindings again. Runtime hold, budget and capacity can keep a valid offer queued.
- The scheduler assigns an existing session one exact turn and persists its link, pending outbox message and offer transition atomically. A distinct durable claim precedes the native call. Restart can resume the original pre-claim turn. A lost post-claim receipt blocks retransmission until the user resolves or recalls it. A late native receipt is retained.
- Recall cancels only a matching locally pending turn. At a later boundary it revokes this offer, retains the send/response record and leaves the other turns alone. An explicit late native response cannot undo the recall. A transport receipt does not establish author acceptance. A single complete top-level assistant response on the exact turn, matching its challenge and followed by native success, establishes that response. The stored row survives event pruning.

## Contract retention

- A user edits or accepts the current contract under the delivery's aggregate revision inside the command transaction. Replaying the same command returns its original receipt. Unchanged criteria and focus preserve the signature. Omitting focus preserves it and passing null clears it.
- The delivery row stores its current contract. Replacing it archives the previous version and signature in the same transaction. The archive survives event pruning and all earlier attempts retain their version numbers. A queued, running or landed linked landing locks contract changes to preserve the terms behind its receipt.

## `src/delivery.ts`

- Review admission also binds the accepted contract version. Updating scope invalidates eligibility of an older passing review even when both commits stay the same. The attempt still records its original verdict.
- `delivery.create` records the requested writer, reviewer, target and scope after resolving both existing local branches in a registered repository root. Replaying the same command returns its original ID.
- `deliveryReviewFor` selects the latest full review for the work ID, repository, reviewer, merge base and source commit. A later failed or incomplete attempt at the same range requires another decision. A branch moving to a different commit leaves the earlier attempts available as history.
- `delivery.read` and `project.deliveries` derive the next actor from Git and persisted attempts. A passing review requires the target branch checked out and an enabled gate before landing. A running gate remains visible after reconnect. A successful landing remains discoverable after the source branch is deleted. A merge observed only in Git has no Pantheon landing receipt.

## `src/project-plan.ts`

- `setPlan`: conductor.plan_set compares expected_revision with the stored plan in the write transaction. Zero creates a missing plan. A stale update, including one that predates user acceptance, returns revision_conflict with the current revision. Conflict details include the writable current_plan and, when the base revision is available, stable ids to put from the attempted input, remove, or reorder. Overlap ids name rows edited on both sides. An order is the attempted relative ordering and omits rows the other conductor added. The daemon returns at most 16 KiB of conflict details, omitting the snapshot first and then the edit list if needed. The conductor reads read_state again and reapplies its edits to the new plan. A legacy caller that omits the revision may create a plan or continue its own legacy plan. The first successful versioned write makes the revision mandatory for all later writes, including by the same conductor. An idempotent replay of a committed command returns its original receipt.
- An accepted item retains its effective acceptance criteria and dependencies across plan writes. A conductor may add revised work under a new ID, or the user may withdraw acceptance before an edit. The comparison treats criteria and dependency order as presentation and reads inherited worker criteria the same way as the plan view.
- `sessionPlace`: A session whose work is committed already reports status ready before its review or gate has passed, so sessionPlace checks a running or blocking review and a running or failed gate before treating ready as the merge stage.
- `placeFailure`: When the session's gate is stale, its last gate_checked verdict is ignored and treated as not run, consistently with how gate_runs drops it in itemView.
- `placeFailure`: A gate run that failed after the last gate_checked verdict (for example a runner error) is the newer failure and takes precedence over the failed step recorded in that verdict.
- `itemView`: When the session's gate is stale, its newest gate_checked verdict is removed from gate_runs so a stale gate reads as not run.
- `projectPlanView`: projectPlanView checks the caller's access with project.read first and then runs the shared reads (needsYou, projectChanges, sessionList) as a user principal with the caller's id, the same way read_state does, so non-user callers see the full plan facts.

## `src/milestone-gate.ts`

- Milestones are a stage gate in array order: a milestone is locked while any milestone before it lacks `done`. An item without a known milestone is never locked. A milestone is met when every item not dropped has a merged session, the same test that gives itemView the landed stage; an abandoned item keeps it unmet until the conductor drops it. A milestone without items is met.
- `done` is stored on the plan row and never reverts, so items added to a done milestone do not lock the ones after it. A met milestone without require_user_accept is recorded done by auto; with it, the view reads waiting_you and needs-you lists a milestone_accept item until the user accepts. Done is recorded when a plan is written, when the user switches or accepts a milestone, and after each session landing (both session.merged sites in workbench-merge.ts); each emits project.milestone_done. Reading the view never writes.
- conductor.plan_set keeps require_user_accept and done of milestones with the same id; the conductor's schema cannot carry them. It refuses with invalid_state a new session id on an item of a locked milestone, judged on the plan being written, and names the blocking milestone's title. conductor.spawn with plan_item applies the same gate and records the new sessions on the item as a plan revision authored by the conductor; a spawn without plan_item is not gated.
- A landing that completes a milestone writes a plan revision authored by pantheon, so a conductor holding the earlier revision gets revision_conflict on its next write. Conflict details show milestones with id, title and checks only, the writable fields.
- These helpers live apart from project-plan.ts so that conductor.ts and workbench-merge.ts can call them without joining project-plan.ts to the control import cycle.
- A met milestone with enabled checks is done, or waiting_you, only after a run that started after the newest landing of its items passed; until then it reads checking, and check_failed once that run failed. Whenever milestones are written and the first such milestone has no current run, a run is recorded on the plan row in the same write and a milestone.check outbox job is queued; a landing of the milestone's items after the run started makes the run stale, so the checks run again. conductor.plan_set keeps check_run only while the milestone's checks are unchanged. project.plan.milestone.recheck drops the failed run, which starts a new one.
- milestone-check.ts runs the job outside the import cycle, dispatched by scheduler.ts: it registers a linked worktree of the newest landing's root at its branch, or of the first root at HEAD for a milestone without landings, waits for provisioning, and runs the commands in order with runChecked, retrying an environment failure once and stopping at the first failure. A run superseded or finished meanwhile is dropped. The finish writes a plan revision authored by pantheon; on failure it tells the plan's session with a [blocked] notice naming the milestone title and the failed command or error. The worktree is removed through workspace.remove when the run ends.
- recoverMilestoneChecks finishes every unfinished run with error daemon_restart and removes its worktree, without a notice; the user can recheck.

## `src/project-status.ts`

- `gateTime`: When measuring gate time in a window, only the last gate boundary event of a session before the window can carry a running session gate into the window, and only if that boundary is session.gate_started.
- `gateTime`: Older session.gate_checked verdicts have no matching gate_started event and only per-step duration_ms values, so their gate interval is reconstructed by ending it at the verdict's created_at and starting it the summed durations earlier.

## `src/project.ts`

- `requireGitRoots`: Every project root must be a git repository with at least one commit because writer sessions work in linked worktrees; when auto git init is enabled, Pantheon runs git init and makes the first commit as the user.
- `requireGitRoots`: Concurrent root checks for the same folder are shared through gitRootChecks, because two simultaneous opens of one empty folder would otherwise each run git init and each make a first commit.
- `requireGitRoot`: git init and the first commit run as the user would from their shell, with their whole environment (identity, global ignores) and their hooks; they deliberately do not use userGit, whose environment allowlist and --literal-pathspecs would change both.
- `requireGitRoot`: A non-repository root whose files are already tracked by an enclosing git repository is rejected instead of initialised, because a nested repository of its own would hide files the outer repository tracks; the user should add the outer repository as the project folder.
- `disjointFromOthers`: New or changed project roots may not equal, contain or lie inside a root of any other project, including removed projects, since opening a removed project's roots restores that project.
- `ownSetting`: ownSetting returns undefined when the project has no value of its own and follows the global setting; for workflow_policy an empty set of own policy settings also counts as following the global one.
- `liveSession`: A session whose process is an idle conversation does not count as live work when checking whether a project can change; idle conversations are closed on demand instead.
- `openProject`: openProject receives no config when the preparer saw a project on the same roots and skipped git; if that project is gone by the time the transaction runs, the open fails with conflict and must be retried.
- `openProject`: Project environment values are never written to the event log; project.opened and project.environment_set events record only env_keys.
- `setProjectGate`: setProjectGate takes gitRoots, the project roots found to be git folders by an async check before the transaction, because the git check cannot run inside the synchronous store transaction.
- `checkEnvironmentRoots`: A project folder cannot be removed while an unfinished session has a worktree from it, because a session's work lands back in the folder its worktree came from and runs that folder's gate.
- `setEnvironment`: After the project environment or folders change, idle conversations are released because an idle process keeps the environment and folders it started with.
- `projectPreparers`: Project preparers run their git work asynchronously before the command transaction and return the handler to run inside it; the synchronous checks at their start still throw before any git runs.

## `src/projects-summary.ts`

- `projectsSummary`: Access checks in projectsSummary use the action project.read for a session principal, because a session reaches this data through its project_read tool; every other principal is checked under projects.summary.
- `projectsSummary`: The project card's brief line is computed only when the user's seen cursor already holds prose; projectBrief then decides whether that prose still matches the current brief items.

## `src/protection.ts`

- `entryPaths`: A protected entry that is a symlink is protected both under its own name and at its resolved target, so a session cannot swap the symlink for a real file and escape the rule.
- `gitMetadata`: In a linked worktree, .git is a file pointing (gitdir:) to the worktree's own metadata folder, and that folder's commondir file names the shared repository metadata; when .git is a directory, gitDir and commonDir are both .git.
- `located`: Git resolves a relative gitdir/commondir value by appending it to its folder and letting the kernel resolve the result, so located must resolve the joined path with kernel semantics (traversal) rather than path.resolve.
- `traversal`: traversal resolves an absolute path the way the kernel does, so '..' after a symlink leaves the symlink's target rather than the link's folder (unlike path.resolve); it records every symlink passed and the first component that is missing or not a directory, and stops following after 40 links.
- `traversal`: An lstat error (such as permission denied) on a path component is treated as the end of the path, because git cannot read past a component the user cannot read either.
- `userConfigs`: Results of the git config queries (user config files and include paths) are cached in memory and reused only while every file they came from has the same dev/inode/size/mtime stamp; concurrent identical reads share one promise.
- `listIncludePaths`: git config --file runs with cwd '/', outside any checkout, so a commondir file planted in a session's checkout cannot make git refuse to read the configuration.
- `configFiles`: configFiles protects, inside the session's writable roots, every path that decides what git reads from the given config files and everything they include, whether or not an include's condition currently holds: each symlink on the way, and the file itself or its first missing component.
- `configFiles`: A relative include path is resolved against the folder of the name git opened, not against the folder of a symlink's target.
- `assertNoHardLinks`: Sandbox creation fails if a protected file has another hard link on the same device as a writable root, because the file could then be changed through that link, which no protection rule names.
- `worktreeSandbox`: A linked-worktree session commits through the source repository's objects folder and its own worktree metadata folder, so only those (plus the workspace and temp dir) are writable; everything else in the source checkout and its .git stays write-protected entry by entry.
- `worktreeSandbox`: worktreeSandbox requires the source folder's .git to be a real directory; a source that is itself a linked worktree, a submodule or uses a separate git dir keeps its metadata elsewhere and is refused with source_metadata_unsupported.
- `worktreeSandbox`: Each writable root must still be a real directory, not a symlink, because a session may replace its own writable root with a symlink and resolving it would grant write access to the link's target.
- `worktreeSandbox`: worktreeSandbox builds on protectionListWithoutWorkspace with sourceRepo omitted, since source entries are protected child by child below; the workspace's .git is a pointer file whose hooks and config cannot be resolved here, so only its agent configuration entries are added for the workspace.
- `worktreeSandbox`: Sandbox write denials override allowed writable roots, so no protected entry may contain a writable root; a denial above a root would block the session's commits, and sandbox creation fails instead.
- `inPlaceSandbox`: A session working in the user's own folder writes the project root directly, so the whole root is writable and only the repository's git settings, agent configuration and other worktrees are write-protected.
- `inPlaceSandbox`: When the in-place root is itself a linked worktree, it commits through its own metadata folder and the shared objects, refs and logs, so those are added as writable roots and the other worktrees' metadata is denied.
- `inPlaceSandbox`: For a non-linked in-place repository, commonDir/commondir is write-denied only on macOS; on Linux it stays writable because bwrap would mount /dev/null over a denied missing path and git refuses an empty commondir.
- `inPlaceSandbox`: In-place writable roots arrive already resolved, so a symlink at or above a root must have been planted later; sandbox creation fails with sandbox_path_replaced rather than resolving it, which would grant write access to the target.

## `src/provisioning.ts`

- `Job.copying`: Job.copying is an AbortController for the dependency folder copy, which runs in-process rather than in the tracked git child, so stopping the child process does not stop it; stop() must abort it separately.
- `worktreeAdds`: git worktree add calls are serialised per source repository (worktreeAdds), because concurrent adds in one repository can read another add's half-written .git/worktrees entry.
- `failWorkbenchTurns`: failWorkbenchTurns writes turn updates and events without opening a transaction; the caller must already hold one.
- `failWorkbenchSessions`: failWorkbenchSessions closes every non-closed session waiting on a workspace whose provisioning failed or was cancelled and returns them so the caller can notify spawners after commit; it does not open a transaction itself.
- `record`: When provisioning fails or is cancelled, the workspace is also removed if a pending workspace.remove job exists for it, because a session deleted while provisioning has no row left and its delete only queued that removal.
- `record`: Before queuing workspace.remove for a discarded provisioning workspace, the empty reservation directory is removed with rmdir, because git worktree removal does not remove a reservation directory git never populated.
- `record`: An rmdir failure on the reservation is ignored because a populated worktree directory is not empty and is removed together with its git metadata by the queued workspace.remove job.
- `startWorkspaceProvisioning`: startWorkspaceProvisioning starts the time-bounded provisioning work asynchronously and returns at once, so it never holds the dispatch loop or a command transaction open while git and copies run.
- `startWorkspaceProvisioning`: Pantheon never creates, populates or removes the user's own folder: in_place workspaces skip provisioning and record() leaves them unchanged.
- `startWorkspaceProvisioning`: If a provisioning child's process identity cannot be read or recorded, the child is stopped immediately, because after a daemon restart an unrecorded process cannot safely be recovered.
- `startWorkspaceProvisioning`: Provisioning git commands run with runGit's own timeout disabled (timeout_ms 0) because the provisioning deadline timer stops the whole process group and records the stop receipt as evidence.
- `startWorkspaceProvisioning`: Provisioning first resolves base_ref to a commit and creates a detached worktree at that commit, then verifies HEAD equals it, so the worktree never follows a source HEAD that moves during setup.
- `startWorkspaceProvisioning`: On a WSL automount, worktrees are added with --lock, because Windows git prunes the registration of a worktree at a path it cannot see unless the worktree is locked.
- `startWorkspaceProvisioning`: A failed dependency folder copy does not fail provisioning: sessions can work without dependencies, so the error is recorded as a workspace.dependencies_skipped event and the workspace still becomes ready.
- `startWorkspaceProvisioning`: The copy_paths cp filter runs once per file and checks for cancellation there, so a stop does not have to wait for a whole tree to finish copying.
- `recoverWorkspaceProvisioning`: After a daemon restart, running provisioning is never restarted into a partially populated directory; it becomes failed only when its process group is confirmed absent, otherwise reconciling, because a missing leader does not prove its descendants stopped.
- `recoverWorkspaceProvisioning`: recoverWorkspaceProvisioning records with tell=false and does not notify spawners, because before recovery a spawner may still look busy with a turn the restart ends; recovery notifies spawners afterwards.

## `src/recovery.ts`

- `recoverArtifacts`: Artifact garbage collection scans every table that has a data column plus events.payload for file names (64-hex digests and .tmp names), so any file referenced by any row is kept; a new table storing artifact names outside a data column would have its files collected.
- `inPlaceUnstarted`: An in-place session carries the user's native id from the start, so a native id does not mean it ever ran; it counts as unstarted while every turn is still queued or running with delivery pending.
- `retireLegacyRows`: On recovery, retireLegacyRows fails and closes work that older versions left in flight and that nothing runs any more: range story sessions and their turns, and queued turns whose origin is lead or continuation.
- `recover`: On restart, only stop-requested sessions with no stored process identity are discarded right away; a stop whose old process may still be running is left to reconcile, which finishes it once termination is confirmed.
- `recover`: For an unstarted session whose worktree is not yet ready, recovery does not enqueue its turns; the turns are enqueued when the worktree becomes ready.
- `recover`: A session with a native id but no process identity whose active turns are all queued with pending delivery is left as it is rather than reconciled: its input was never handed to a start, and its last process had already exited.
- `recover`: Waiting notices queued behind the session's first turn need not have an outbox entry; they run after the first turn as the turn queue drains.
- `recover`: Review, baseline and change-story sessions open in state running with only a queued first turn, so on restart such a session without process identity or native id whose turns are all pending in the outbox is unstarted, not interrupted.
- `recover`: On restart, session.turn outbox entries flagged resume are marked done and never replayed, because a lost resume handshake may already have spawned the runtime session.
- `reconcile`: Unfinished rollbacks are completed in reconcile, not in recover, because restoring the checkpoint runs git asynchronously and recover's work happens inside a synchronous transaction.
- `reconcile`: When termination of a reconciling session's old process cannot be confirmed, reconcile leaves it reconciling so the user can resolve it with session.resolve.
- `reconcile`: Interrupted waiting notices that never reached the session are kept (session goes back to running and the first is enqueued) unless a stop was requested; all other interrupted turns fail.
- `reconcile`: If the daemon restart interrupted a requested stop, reconcile completes it with the discard the stop asked for instead of recovering the session.

## `src/remote-tools.ts`

- `serveSessionTools`: Error handlers on the socket and the tools child only kill or destroy the opposite side; each error is followed by a close event, and the close handlers do the bookkeeping and end the other side.
- `serveSessionTools`: The session tools socket is bound inside a fresh private temp directory, chmod 0600, and only then renamed to its public path, because every connection spawns a tools process with the session's credentials and no other account may connect even briefly.

## `src/remote-workspace.ts`

- `deviceWorkspace`: A device that its probe reports as online always has `home` set, so deviceWorkspace may read device.home without a check.
- `deviceWorkspace`: The session tools socket on a device lives at ~/.pantheon/s/<workspace>.sock, not under the project's remote directory, because a Unix socket path is limited to 104 bytes on macOS.
- `remoteSessionSpec`: A device session's sandbox must let the runtime write the bare repository's objects directory and the worktree's metadata folder (repo.git/worktrees/<id>), because a worktree commit writes there, just as a local worktree does.
- `remoteSessionSpec`: The device worktree's .git file is write-protected from the runtime because the sync's git commands run in that worktree and must keep reading the repository that file points at.
- `remoteSessionSpec`: A device session passes only NATIVE_ENV_ALLOWLIST as its env allowlist because the daemon's own environment variables describe this machine, not the device.
- `deviceRun`: deviceRun ignores errors on the child's stdin because a transport that exits before reading its input is already reported as a failure through its non-zero exit code.
- `SYNC_REFS`: Sync refs under refs/pantheon/sync/<workspace>/: head and in carry a turn's start (HEAD and checkpoint files) to the device; out and out-head bring the device's files and HEAD back; base and base-head are the files and HEAD the device was last known to hold; local keeps this machine's files from before a merge that left conflicts.
- `known`: A missing base sync ref means no turn has landed on the device yet (or the device worktree was recreated), so there is no known device state to merge from.
- `prepareRemoteWorkspace`: prepareRemoteWorkspace serialises preparation per device and remote repository because the sessions of a project share one bare repository on a device, and concurrent git init, config and worktree commands on it collide.
- `prepareDevice`: prepareDevice configures the device repository's user.name and user.email from the source repository's committer, otherwise a commit made on the device carries the device's own git identity into the project's history.
- `prepareDevice`: prepareDevice deletes the session socket file before the runtime starts, because a socket left by an earlier runtime makes the SSH socket forward fail to bind.
- `prepareDevice`: The device repository sets core.excludesFile to /dev/null so the device ignores exactly what this machine ignores; the device user's own global excludes file would otherwise drop files from the sync.
- `prepareDevice`: Before adding a device worktree, prepareDevice runs git worktree prune to drop the record of a worktree directory that was deleted on the device, which would otherwise block the add.
- `prepareDevice`: When a device worktree is newly created, the base and base-head sync refs are deleted, because the new worktree holds none of the files the last sync knew and a pull against the old base would delete them locally.
- `excludesOnDevice`: excludesOnDevice writes the global excludes file first and the repository's info/exclude after it, because in one ignore file the last matching rule wins and the repository's rules override the global ones.
- `pushRemoteWorkspace`: pushRemoteWorkspace must run after pullRemoteWorkspace: it writes only the paths that differ from the device's last known files (base), so the device's changes must already be pulled.
- `pushRemoteWorkspace`: Without a base sync ref the device worktree was just created at HEAD, so pushRemoteWorkspace uses the device HEAD as the merge base.
- `pushRemoteWorkspace`: pushRemoteWorkspace lands files with a two-tree read-tree -u -m, which leaves a file the device changed since the base alone and stops when the snapshot changes that same file; it works in a temporary index so the device worktree's real index keeps what is staged.
- `pushRemoteWorkspace`: The push's read-tree steps on the device use a temporary GIT_INDEX_FILE so the device worktree's real index keeps what is staged there.
- `pushRemoteWorkspace`: After a push only the paths the sync wrote or that HEAD moved are reset to the new HEAD in the device's index; other index entries keep what was staged on the device.
- `pushRemoteWorkspace`: The xargs call that resets index paths is guarded by [ $# -eq 0 ] because xargs may run its command once with no paths, and git reset without paths would reset the whole index.
- `mergeDeviceWorkspace`: mergeDeviceWorkspace rewrites the device's exclude rules before snapshotting, so an ignore rule this machine gained since the last push keeps the device's file at that path out of the pull.
- `mergeDeviceWorkspace`: git merge-tree --write-tree exits with 1 for a merge with conflicts, whose tree holds the files with conflict markers; only other non-zero codes are errors.
- `mergeDeviceWorkspace`: The pulled files are applied with read-tree -u -m from the local snapshot's tree so that git refuses a path whose file was saved after the snapshot was taken; this runs in a temporary index so the user's staged changes stay in the real index.
- `mergeDeviceWorkspace`: The pull's read-tree steps on this machine use a temporary GIT_INDEX_FILE so the real index keeps what the user staged.
- `mergeDeviceWorkspace`: Moving local HEAD to the device's HEAD uses update-ref with the old value; if it fails because a commit was made locally after HEAD was read, that commit stays and the case is treated as both sides having committed.
- `mergeDeviceWorkspace`: After a pull only the paths the sync wrote or that HEAD moved are reset to HEAD in the local index; the user's other staged entries stay.
- `mergeDeviceWorkspace`: Path lists from git diff-tree must not be trimmed, because a file path may start or end with a space.
- `mergeDeviceWorkspace`: The local index reset is skipped when the path list is empty, because git reset with an empty pathspec file would reset the whole index.
- `pullRemoteWorkspace`: pullRemoteWorkspace merges the device worktree's files and HEAD into the local worktree, leaving ignored files alone on both sides; after a merge with conflicts it throws, but the local worktree has already been updated with the conflict markers.
- `pullingSink`: pullingSink holds a turn.completed event until the device's changes are pulled back, then delivers it followed by the events that arrived meanwhile, in order; a failed pull turns a completed turn into a failed one.
- `pullingSink`: Each pull in pullingSink is registered in ctx.completions so shutdown waits for it, because a pull writes the local worktree and the store.
- `deviceTurn`: The device attachments directory is writable by the runtime, so deviceTurn removes a symlink planted there instead of following it, and writes copies with set -C (noclobber) after rm -f.
- `deviceOwner`: A deleted session's row may be gone before its worktree is removed, so deviceOwner falls back to the project's session.opened events to find the device session that owned a worktree.
- `deleteSyncRefs`: deleteSyncRefs runs git asynchronously and must be called outside a store transaction.
- `removeRemoteWorkspace`: Only this machine (device 'local') has no ssh target, and it never runs a device session, so a device found as a worktree's owner always has device.ssh set.
- `removeRemoteWorkspace`: The workspace keeps remote_cleanup_pending until the device cleanup succeeds, and every probe that finds the device online runs the cleanup again, so a device that was offline or dropped the connection still loses the worktree, temporary files and sync refs.

## `src/repo-history.ts`

- `repoLog`: In a new repository the branch has no commit yet: rev-parse --verify --quiet HEAD exits 1, and repoLog returns an empty log instead of failing.
- `repoLog`: repoLog uses git log --topo-order because the web history graph's lanes need every commit listed before its parents.
- `repoCompare`: When the compared head is given as a SHA it names no branch, so repoCompare treats the single session worktree whose HEAD is at that SHA as the compared worktree (none if several match).
- `conflictFiles`: git merge-tree exits 129 (usage) on git versions without --write-tree; conflictFiles then returns undefined, meaning no conflict preview is available.
- `firstConflict`: With the diff3 and zdiff3 conflict styles the merge base's lines sit between ||||||| and =======; firstConflict excludes them from base_lines.
- `repoCommitAfter`: repoCommitAfter verifies that the candidate commit's first parent is the given commit, because a side branch can exclude part of the first-parent line from the rev-list count.
- `hunks`: In a -U0 diff hunk header a count of 0 means an insertion after line `start` (or a deletion after `new_start` on the new side), not a range starting at that line.
- `repoBlame`: When the file preview is truncated, repoBlame blames only lines 1..N that the preview holds, the last one possibly only partly shown.
- `repoBlame`: repoBlame uses git blame --incremental because it prints one header per run of lines from a commit, whereas porcelain output repeats every line.
- `repoBlame`: In git blame --incremental output each run of lines from one commit opens with '<sha> <original line> <final line> <line count>', followed by detail lines such as author and author-time (Unix seconds).
- `repoBlame`: git blame --incremental emits runs in the order it settles them, not by line, so repoBlame sorts runs by start line before merging adjacent runs of the same commit.
- `repoBlame`: For a -U0 deletion hunk new_start is the line before the deleted lines, so a pending range mapped onto a deletion starts one line after it.
- `repoFileHistory`: git log --follow --name-only reports the file's name as of each change, including names before a rename; repoFileHistory uses that name per commit for co-change counting.

## `src/repo-write.ts`

- `PLAIN_DIFF`: Repository diffs are produced with --no-color, --no-ext-diff, --no-textconv, --no-relative and fixed a/ b/ prefixes because the web panel and git apply consume these patches, so the user's diff display configuration must not change them.
- `PATCH_CONTEXT`: Patch reads pass --unified=3 because git apply -R needs context lines around an interior hunk whatever diff.context the user configured; only patch reads pass it, because the option turns patch output on.
- `SavedFile`: A SavedFile holds a copy path and mode for a regular file, a link target for a symlink, or neither when the path was absent at discard time (undo then deletes it).
- `SavedFile`: SavedFile.state is the stateOf string ('absent', 'link <target>', 'file <mode> <sha256>' or 'other') taken when the file was saved; undo accepts a file still in that state.
- `SavedIndex`: SavedIndex.entries are index lines in `git ls-files -s` format, absent lists selected paths that had no index entry, and flags maps each path to the hex flags `git ls-files --debug` printed.
- `Undo`: Undo.discarded holds the stateOf string of each file right after the discard, in the same order as Undo.files; undo refuses a file that changed from both that state and its saved state.
- `undos`: Discard undo records are held only in daemon memory, keyed by undo id; a daemon restart loses every pending undo.
- `ASSUME_UNCHANGED`: ASSUME_UNCHANGED, INTENT_TO_ADD and SKIP_WORKTREE are bits of the index entry flags that `git ls-files --debug` prints in hex.
- `recoverDiscardBackups`: On daemon start all discard backups are deleted, because the undo records that referenced them lived only in the stopped daemon's memory.
- `recoverDiscardBackups`: recoverDiscardBackups first forgets in-memory undo records pointing into the backups directory, because a Control created again in the same process still sees the previous one's module-level records.
- `checkedParents`: Before reading or writing a file, checkedParents refuses it if any of its parent folders below the root is no longer a real directory, for example replaced by a symlink, so discard and undo cannot write outside the project.
- `checkedParents`: checkedParents accepts a missing parent folder, because writeBack recreates the missing folder and those below it.
- `restore`: restore checks each file's parent folders again right before writing it, because writing the previous file yielded and let other work change the tree.
- `selectedFiles`: `git ls-files -s --debug -z` prints each entry as `<mode> <object> <stage>\t<path>` followed by detail lines ending with its flags in hex; selectedFiles parses that layout.
- `selectedFiles`: Discard and commit refuse a selection that is not exactly individual files, because a deleted directory's path is still a recursive Git pathspec and would pull in tracked files below it.
- `restoreIndex`: restoreIndex re-marks intent-to-add entries with `git add -N`, which works only when the file exists in the worktree; intent-to-add paths whose file is gone are restored from the saved entries instead.
- `restoreIndex`: restoreIndex first writes a mode 0 entry for each path to drop every stage of it, so a conflict's stage 1-3 entries do not remain alongside the restored stage 0 entry.
- `discard`: A staged deletion whose file was recreated in the worktree is both tracked and untracked; discard treats it as tracked and excludes it from the untracked files it deletes.
- `discard`: discard restores tracked files with the user's git so that filters such as git-lfs write the real content back.
- `checkPatchEncoding`: checkPatchEncoding validates the bytes of git's diff against HEAD as UTF-8 before decoding, because removed lines may no longer exist in the worktree file.
- `discardPatch`: git apply --numstat names only the destination of a rename, so discardPatch reads numstat in both directions to save both paths for undo.
- `discardPatch`: discardPatch refuses paths with staged changes, because the patch is against HEAD and reverse-applying it would leave the staged lines in the index.
- `discardUndo`: discardUndo clears the undo's expiry timer before restoring, because expiry during the restore would delete the backup it copies from.
- `discardUndo`: discardUndo accepts each file either in the state the discard left it or in its saved state, because an undo that failed partway may already have put some files back.
- `discardUndo`: A failed undo keeps its record and re-arms its expiry timer so that the undo can be tried again until it expires.
- `commit`: commit leaves out of `git add` a path that is in neither the index nor the worktree, such as a rename's old path, because git add refuses it; `git commit --only` still records its removal.
- `commit`: When the commit fails, commit restores the saved index entries, because git leaves what `git add` staged in the index.
- `commitFolderPaths`: commitFolderPaths builds the commit in a private index from HEAD and afterwards publishes to the user's index only entries that were not already staged, so the user's staged changes stay as they were.
- `commitFolderPaths`: commitFolderPaths holds index.lock from reading the index until publishing it, which prevents a concurrent stage in between; an existing lock fails with resource_busy.
- `optionalConfig`: optionalConfig returns null when the key is unset, which git config --get signals with exit code 1; other failures throw.
- `push`: push uses a full refspec refs/heads/<branch> so it pushes only this branch, whatever push.default says.
- `push`: push sets GIT_TERMINAL_PROMPT=0 and, when neither GIT_SSH_COMMAND nor core.sshCommand is set, ssh BatchMode, so it fails at once where a password or host key prompt would otherwise hang.
- `isRepoWrite`: isRepoWrite only checks the command type prefix; it narrows the input type safely only because Control.execute has already validated the command and its input.
- `prepareRepoWrite`: prepareRepoWrite runs git to completion before the store transaction that records workspace.repository_changed and the receipt, so the repository change is not rolled back if the transaction fails.
- `upstreamOf`: git rev-parse @{u} exits 128 when HEAD is detached, has no upstream, or its upstream is gone; upstreamOf then reports no upstream (null).
- `repoWorkingDiff`: repoWorkingDiff reports only the project's first root folder: its staged, unstaged and untracked changes against HEAD.
- `repoWorkingDiff`: repoWorkingDiff diffs the worktree with the user's git so that clean filters and autocrlf compare it as a commit would.
- `repoWorkingDiff`: repoWorkingDiff diffs untracked files by adding them as intent-to-add to a temporary index holding only them, which shows them all as new files in one git diff run without touching the real index.

## `src/resident.ts`

- `assignResident`: project.resident.since marks where the resident's turn counts start; assigning the session that is already resident returns early and keeps the existing since mark.
- `assignResident`: Making a session resident first registers it as the default bot (residentBot), so the resident and the default bot are always one session; stopping the resident leaves the default bot and its session in place.
- `setProjectResident`: A main agent session that carries a bot other than the default bot cannot become the resident.

## `src/review-removal.ts`

- `reviewsRoots`: reviewsRoots splits each project folder into parent and name so that only the parent is resolved with realpath and the expected reviews path under it is checked literally against its resolved form.
- `reviewsRoots`: A reviews folder is used for removal only when its real path equals the expected path, lies inside the resolved parent and is a directory, because a symlinked reviews path could otherwise point recovery's deletion at any directory under the managed root.
- `recoverReviewDirectories`: recoverReviewDirectories does not open a transaction; its caller owns the startup transaction.

## `src/review-verdict.ts`

- `passingReviewers` returns the active runtimes when the round completed, each active reviewer passed, and the review contains no explicit rejection or unresolved blocking finding. A reviewer replaced because of a usage limit cannot supply the independent pass for its replacement.
- `blockingUnresolved` includes stale blocking findings until the user records a resolution.

## `src/review.ts`

- `prepareRangeReview` checks an optional preview against the resolved merge base and head before allocating reviewer sessions. The active-range check includes the project and source root. A range with an empty patch does not start a reviewer.
- `requireCrossReview`: requireCrossReview ignores the model-specific weekly quota windows (seven_day_opus, seven_day_sonnet) when deciding whether a runtime is over quota, because the reviewer's model is not chosen at that point.
- `requireCrossReview`: The writer's own runtime may review its work only when the project's reviewer choice resolves to it or no other runtime can currently review; otherwise a request for it is refused as 'same runtime as the writer'.
- `sessionChanges`: sessionChanges does not check the caller's access to the session; its callers must have checked it already.
- `sessionChanges`: sessionChanges reads the review diff through checkedPath, because reading this one artifact must not grant the caller the general workspace.read capability.
- `reviewsSinceLanding`: reviewsSinceLanding returns a session's reviews oldest first and drops reviews requested before the session's last session.merged event, so round counting and blocking checks restart after each landing.
- `requireNoBlockingReview` checks for an explicit fail verdict in those rounds even if the reviewer recorded no blocking finding. The refusal identifies the review and the rejecting runtime. A passing round requested after the rejection clears it. Lifecycle event sequence distinguishes overlapping requests, including events with the same timestamp. Rows without lifecycle events retain request insertion order. Missing historical verdicts alone do not block readiness. User-initiated landings keep their own admission rules.
- `startSessionReview`: Review rounds are counted only since the session last landed, because a conductor stays open after it lands and each later change gets its own REVIEW_MAX_ROUNDS rounds.
- `prepareRangeReview`: review.range passes requested paths as :(literal) pathspecs so a file name containing * or ? names that file rather than a glob pattern.
- `prepareRangeReview`: A legacy session's range segment with include_merged owns side-branch commits too, so prepareRangeReview walks the requested branch's first-parent line and keeps the commits that the segment's own range contains.
- `reviewExecutionReader`: A failed reviewer turn's error code is taken first from the session's agent.turn.completed event for that turn, which carries the runtime's own code; a turn that failed to launch has only the error_code of its turn.failed event.
- `reviewExecutionReader`: A reviewer turn that failed to launch has no agent.turn.completed event, so its error code comes only from its turn.failed event.
- `reviewerRuntime`: A review that runs on the writer's own runtime still runs in its own separate read-only reviewer session.
- `startReview`: startReview does not open a transaction; its caller commits the database work.
- `startReview`: The bounded review prompt is stored in the file store and its hash kept as review.input_hash, because recordFinding checks every finding's quote against those stored input bytes.
- `openReviewer`: When a reviewer model is chosen explicitly, openReviewer uses only the explicitly chosen effort and never the default effort, because a default effort may not fit the chosen model.
- `recordFinding`: recordFinding does not open a transaction or deduplicate; its caller owns the transaction and the command or native event deduplication.
- `recordFinding`: After recording an open finding, recordFinding triggers markStaleFindings, because the reviewed session may already have committed past the reviewed range before the finding arrived.
- `quotedLocation`: A finding location of the form path:N or path:N-M is moved to the new-file line, nearest N, of an added or context line of the reviewed diff that contains the quote's first line; when none matches the location is kept as given.
- `markStaleFindings`: markStaleFindings marks open, unresolved findings stale when their quote is no longer in the diff of the session's current range after its head moved past the reviewed range; git runs in the background, so the marks arrive later in a separate transaction.
- `findingFiles`: findingFiles returns undefined when any open finding has no path:line location, meaning the whole diff must be read instead of only the named files.
- `staleFindings`: staleFindings only judges the findings that were open when it started; a finding recorded while git ran may name a file the limited diff leaves out, and its own recording checks it.
- `settleReview`: settleReview's reconciled map holds the tracked written state of the review's reconciling sessions and must be read before the transaction.
- `settleReview`: A failed reviewer fails only itself: a review stays running while any reviewer is queued or running, then completes if at least one reviewer completed; on daemon recovery it completes only if every reviewer completed.
- `notifyRequestingSession`: A review that a session requested is delivered back to that session as a message, not through a lead's inbox.

## `src/routines.ts`

- `nextClock`: nextClock builds the candidate local time separately for today and tomorrow, so a clock time skipped by a daylight-saving change on one day is not carried over into the next day.
- `runRoutine`: A routine precheck's {since} placeholder comes from the routine's own woken_at, else saved_at, not from the event history, because the event history may be pruned.
- `runRoutine`: A routine precheck runs with the project env plus the native environment allowed for sessions the user opens, the same environment gate commands get.
- `runRoutine`: A precheck whose spawn rejects (for example an unusable argv) before any child exists is logged as a diagnostic and treated as exit code null, so the routine is skipped as a failed precheck.
- `runRoutine`: When deciding whether a routine changed while its precheck ran, woken_at is ignored, because a wake by another run moves only woken_at and is not a change of the routine.
- `timerHandlers`: A removed project keeps its routines so they work again if it is reopened, but its routine timers run none of them; they only reschedule.
- `runRoutine`: A routine with a bot_id wakes only that bot, through a system message in the channel so that the wake limits apply; it never falls back to the resident when the bot has no live session, and a routine without bot_id wakes the resident as before.
- `projectRoutines`: The latest-run query relies on SQLite's bare-column rule: with max(sequence) in a GROUP BY, the other selected columns come from the row holding the maximum sequence.

## `src/run-state.ts`

- `RunTimes`: RunTimes values are Unix epoch milliseconds marking when a session's phases began; a phase whose own time is missing is timed from the newest progress event (or from opening, or now).
- `runPhase`: runPhase's `request` argument is the session's oldest pending permission request; its creation time is when a waiting phase began.
- `runPhase`: A session listed as running with no running turn has a queued turn that has not started yet (possibly a steer); runPhase shows it as 'starting' since that turn's first event.
- `runTimes`: runTimes reads events of both session and turn aggregates; `sessionOf` maps turn ids to their session ids so a turn's progress events count for its session.
- `turnPause`: A running turn is 'compacting' while its newest agent.context.compacting event has no later compacted event, and 'retrying' while no tool call or message text followed its newest agent.turn.retrying event; only events since the turn last entered running count.

## `src/runtime-config.ts`

- `prepareRuntimeConfig`: prepareRuntimeConfig must run before the command transaction because probing the runtime's version performs asynchronous I/O.

## `src/runtime-findings.ts`

- `approvedAt`: approvedAt is keyed by lane and tool call id: a tool call that needed approval is timed from the user's decision, not from while it waited for that decision.
- `toolDone`: A runtime-reported tool duration of exactly 0 ms is a real measurement and is used as-is, unlike a zero interval between two daemon receipt times, which says nothing about the call.
- `approval.rejected`: An approval.rejected event can also come from a runtime or session rejection with no user decision; only an event with decided_by or a causation id ends the approval wait and starts permission delivery timing.
- `pending`: In a live view an unmatched start is reported as open only if the authoritative entity (turn, approval or session) is still pending; in a historical view an unmatched start has no proven outcome and is omitted.
- `pending`: A historical unmatched start event in runtime findings has no proven outcome, so it is left out rather than reported as open or failed.

## `src/runtime-status.ts`

- `RETRY_MS`: Automatic runtime reconnects wait 30 s, 1, 2, 5 and 10 minutes before successive attempts; the last wait (10 minutes) repeats until the runtime connects.
- `refreshRuntimeStatus`: refreshRuntimeStatus runs each runtime's preflight, or for an ACP-profile runtime its ACP initialize handshake via adapter.reconnect; concurrent callers share one refresh in flight per context.
- `refreshRuntimeStatus`: A failed ACP handshake during a status refresh only records handshake=false, which keeps the runtime unlisted; it does not mark the runtime disconnected or hold any of its sessions.
- `refreshRuntimeStatus`: When an ACP runtime's handshake result changes, a runtime.handshake_changed event is written for every project, because the interface lists ACP runtimes by their handshake and must re-read it.
- `findInstalledRuntimes`: When a runtime adapter refuses its configuration during a refresh, the runtime stays absent, the same as when that happens at daemon start.
- `runtimeStatus`: runtimeStatus waits until every ACP runtime has a handshake result, because a handshake that is still running, or was not run because its adapter was added after the refresh began, has not failed and must not be reported as failed.
- `retryLater`: A scheduled reconnect retry does nothing if it is no longer the runtime's current retry, because a reconnect or config change queued before it may already have settled the runtime.
- `retryLater`: retryLater ignores the error of reconnectNow because the failure is already stored on the runtime's connection status, which decides whether to retry again.
- `restoreRuntimeConnection`: After a successful reconnect, the runtime status is refreshed if its last preflight still lists it as not installed, because the runtime evidently runs again.
- `reconnectRuntime`: After a user-initiated reconnect fails, the automatic retry backoff restarts from its first wait.
- `updateRuntimeQuota`: Quota windows are account-wide: an update from any session of a runtime replaces the stored windows of the same name and keeps the others.

## `src/runtime-vendor.ts`

- `RUNTIME_VENDOR`: RUNTIME_VENDOR lists only runtimes that run a single vendor's models (claude, codex, gemini); multi-model clients deliberately map to 'unknown'.
- `runtimeIndependence`: If any writer runtime has an unknown vendor, no reviewer counts as 'other_vendor', because that writer may run any vendor's model.

## `src/scheduler.ts`

- `tick`: tick runs autoMergesRead before processing outbox jobs so that merge jobs see the merges that turns which just ended have admitted.
- `tick`: When shutdown begins while an outbox job is awaited, tick stops and leaves the remaining jobs pending for the next daemon run.
- `tick`: tick re-reads each outbox job's state before running it, because a command may have settled the job while an earlier job was awaited.
- `tick`: tick marks an outbox job of a kind no handler takes any more as done, so it does not stay pending forever; permission.answer jobs are skipped there because a later loop in tick delivers them.
- `tick`: A permission answer whose request the runtime does not know is marked done, because adapters register a request before raising it, so a running process without it has lost it and retrying cannot help.
- `tick`: A permission answer the runtime refused is marked done without a delivery error, because the refusal reopened its approval, which carries the reason.

## `src/session-recap.ts`

- `TurnSummarizer`: A TurnSummarizer sends one prompt to a model that may use no tools, resolves to its reply, and must stop when its AbortSignal fires.
- `recapSession`: recapSession asks the summarizer in the background and neither the turn nor the next one waits for it; if it fails, or a newer turn or permission event arrived meanwhile, no recap is recorded.
- `recapSession`: A compaction turn is never recapped, because its input is runtime instructions, not the user's words.

## `src/session-search.ts`

- `Document.position`: A search document's position orders messages within a session at equal `at`: user input uses the session_turns rowid, an agent reply uses the event sequence of the reply's first message delta, and titles and branches use 0.
- `IndexState.sequence`: IndexState.sequence is the largest event sequence in the whole events table at the time the session was indexed; the next update reads only events with a larger sequence.
- `IndexState.horizon`: IndexState.horizon records the event retention horizon at index time; event pruning changes the horizon, which invalidates incremental indexing and forces a full rebuild of the session's documents.
- `IndexState.activity`: IndexState.activity is the latest event created_at (Unix ms) over the session and its turns; title and branch documents use it as their `at`.
- `IndexState.turns / fingerprint`: IndexState.turns is the number of session turns at index time and fingerprint is a SHA-256 over [rowid, turn id] of those turns in rowid order; a mismatch on the prefix means turns were removed or reordered and forces a rebuild.
- `IndexState.orphans`: IndexState.orphans is a JSON array of turn ids that message deltas referenced while no such turn belonged to the session; if such a turn later appears, the session is rebuilt instead of updated incrementally.
- `sortedMatches`: sortedMatches (1000) is the FTS match count up to which a search sorts its matches directly; above it, the search walks the display-order index instead.
- `SessionSearch`: The session search index is derived data: SQLite triggers enqueue the session into session_search_pending inside the same transaction as the source change (sessions, session_turns, events, workspaces), so no change can be committed without its reindex being queued.
- `SessionSearch.indexedAt`: SessionSearch.indexedAt maps session id to the Unix ms time it was last indexed; entries older than reindexGapMs are dropped, and sessions still in the map are skipped when choosing the next pending session.
- `SessionSearch constructor reindexGapMs`: reindexGapMs (default 2000 ms) is how long a session waits after being indexed before it is indexed again; it exists because indexing reads all of the session's turns and a streaming reply enqueues its session on every message delta.
- `SessionSearch constructor`: When session_search_documents predates the position column, the constructor adds the column with default 0 and drops the old session_search_order index; the old documents keep serving searches until each session is reindexed.
- `SessionSearch.schedule`: If a background index update throws, the error is stored rather than crashing startup, indexing stops, and every later search call rethrows that failure to its caller.
- `SessionSearch.update`: The branch document is empty when `git symbolic-ref` fails, which happens for a detached HEAD or a removed worktree; such sessions have no searchable branch.
- `SessionSearch.update incremental`: Incremental session search indexing (appending only new events and turns to the saved documents) is exact only while every event the saved documents were built from still exists (retention horizon unchanged) and no newly seen turn already has events at or below the saved sequence; otherwise the session's documents are rebuilt from scratch.
- `SessionSearch.update`: A turn that was already indexed but has no stored user-message document (for example empty input) gets its queue time by looking up its latest turn.queued event, because that event is older than the events read in this incremental update.
- `SessionSearch.update pairs`: Each document also stores 'pairs' tokens of the form ^xy$ for every adjacent character pair, because the FTS5 trigram tokenizer cannot match queries shorter than three characters; two-character searches match against the pairs column.
- `SessionSearch.search`: SessionSearch.search sorts matches directly when there are at most sortedMatches (1000) FTS matches; with more, it walks the session_search_display index in display order and stops once the result limit is filled, so it never loads text for documents beyond the limit.

## `src/session-stall.ts`

- `sessionStall`: sessionStall returns the Unix ms time at which the running turn began to stall (last activity plus STALL_MS, or the open tool call plus HUNG_CALL_MS); it returns undefined while the turn is not stalled or there is no running turn.
- `tickSessionStalls`: tickSessionStalls runs on every tick, so its SQL predicate on session_turns state IN ('queued','running') must stay identical to the partial index session_turns_active in packages/store so SQLite can use that index.
- `tickSessionStalls`: A stall is not stored anywhere, so tickSessionStalls emits a session.turn_stalled event so open views learn about it; it emits once per stall by comparing the latest such event time with the stall start.

## `src/session-tasks.ts`

- `sessionTasks`: sessionTasks folds a session's tasks from the runtime's task events and reconciles them with background lists: a listed task not seen before gets a new running row, a running background task missing from a later list is marked completed with end_reason ended_in_background, and any still-running task is marked stopped (process_restarted) when the agent process starts anew or exits.
- `sessionTasks`: When the runtime moves a foreground task to the background, the background list reports it under the same task id, so the existing task row is flagged background rather than a new row being created.

## `src/session-thread.ts`

- `session.conductor_messaged entry`: conductor.message stores the turn input with a first line '[Pantheon] From the main agent "<title>":'; the session thread strips that header line to show only the message text, so the two formats must stay in sync.
- `session thread turn_ended from delivery`: An injected steer or a turn whose delivery failed can reach completed or failed at delivery time without an agent.turn.completed event, so the thread adds a turn_ended entry at the delivery time for such turns.

## `src/session-tick.ts`

- `ESCALATION_MS`: A pending permission request unanswered for more than ESCALATION_MS (10 minutes) is escalated exactly once, which means the user gets a reminder via needs-you.
- `tickSessions`: A stuck merge is not stored anywhere, so tickSessions emits a session.merge_stuck event so open views learn about it; it emits once per stuck merge by comparing the latest such event sequence with the merge progress sequence.

## `src/session-wake.ts`

- `waitingNotice`: Notice turns that have not yet reached their session are recognised by origin 'notice' or 'tracker'; 'tracker' is a legacy origin value still present in stored session_turns rows and must still be accepted.
- `queueTurn`: queueTurn starts the turn immediately on an idle session by enqueueing it in the outbox; on a running session it does not enqueue anything and the turn waits outside the outbox until the running turn ends.
- `queueTurn`: When queueTurn wakes a session whose merge is blocked, it keeps the blocked merge state, because a blocked merge waits for the user and the notice about the block is itself what starts this turn; other merge states are cleared.
- `openSideSession`: openSideSession inserts the session and turn rows directly and emits session.opened and turn.queued itself, because those events must carry the side-session purpose, which the generic insert() helper cannot add.
- `deliver`: A channel message wakes a bot in this order: its session must carry the bot (not_accepting, also when the session refuses a notice), the project must be within budget (budget), a message within BATCH_MS (30 s) of the last one delivered to the bot joins it without a new wake, and only a message of a bot or of Pantheon meets the wake limit (wake_limit); a message of the user never does.
- `overWakeLimit`: The wake limit counts the non-user messages that woke the bot since 00:00 UTC and the time of the newest one; a bot without a wake setting gets 12 a day and 60 seconds apart, and quiet hours are minutes of the UTC day that wrap past midnight when the start is later than the end.
- `route`: A target that is skipped keeps its reason on the message (skipped) and stays out of delivered_to, which is what the hop count and the 30 s window read.
- `postSystem`: A system message is checked against the wake limit like a message of a bot, so signals, delivery decisions, routines and follow-ups cannot wake a bot faster than its limit.

## `src/session.ts`

- `interrupts`: The in-memory interrupts map holds, per running turn the user interrupted, the ids of the user's own (origin-less) turns queued behind it at that moment; when that turn ends interrupted, the end is recorded as a cancel rather than a failure and those queued turns are cancelled too.
- `launching`: The launching set holds sessions whose native process is being started and has no SessionHandle yet; code that checks for a live handle must also check launching to avoid treating a starting session as idle.
- `appContexts`: appContexts keeps only the latest context an MCP interface sent for each session and holds it until a user turn (a send, or a steer that was actually delivered) carries it, after which it is removed.
- `holdQueuedHandoff`: holdQueuedHandoff must run inside the caller's transaction; it records only the first held turn id, and the session's queued turns themselves remain the source of message order.
- `advanceQueuedHandoffs`: advanceQueuedHandoffs enqueues the oldest held input only once the old process has confirmed its stop: no handle, not launching, no stop pending or requested, not reconciling or closed, and past any retry_at.
- `recoverQueuedHandoff`: recoverQueuedHandoff is called by recovery only after it has confirmed the previous process ended, and inside recovery's transaction.
- `recoverQueuedHandoff`: An explicit discard (stop_requested) takes precedence over queued-handoff recovery, even when the held input's delivery state is unknown.
- `recoverQueuedHandoff`: During queued-handoff recovery every interrupted turn that is not in the held queue has already been marked failed, so the session is unsnoozed with reason turn_ended exactly when such turns exist.
- `retryQueuedHandoff`: A held handoff input is retried (exponential backoff, up to HANDOFF_RETRIES attempts) only when the runtime returned a known rejection or the send failed before dispatch; an exception thrown after dispatch leaves delivery unknown and blocks the handoff with delivery_unknown instead of retrying.
- `reviewsRoots`: reviewsRoots returns the reviews folder of every project folder, including each project's next review folder and every other directory in the managed workspace roots, because those may hold reviews of projects whose rows were deleted.
- `endReconciledTurns`: endReconciledTurns defers afterSpawnedTurn with queueMicrotask so that it runs after the caller's transaction has committed.
- `unsnooze`: unsnooze must run inside the caller's transaction; it clears snoozed_at and emits session.unsnoozed to bring the session back to the inbox.
- `closeReconciledSession`: closeReconciledSession must run inside the caller's transaction, after the caller has confirmed the process terminated and has read the write-audit state (audited) before the transaction started.
- `mergesPreparing`: mergesPreparing holds sessions whose session.merge is committing their uncommitted files before the merge transaction is admitted; such sessions refuse new input.
- `queueInput`: queueInput handles both session.send and session.steer; origin 'agent' marks input written by another session rather than by the user.
- `interruptSession`: interruptSession asks the runtime to end the running turn while keeping the session alive; the interrupt also cancels the user's own turns queued behind it, while queued turns with an origin (notices, compaction, etc.) still run afterwards.
- `stopBackground`: stopBackground only requests the stop from the runtime; the stop is confirmed when the runtime's next background task list no longer contains the task, not by the call's return.
- `prepareResolve`: For session.resolve with choice close, prepareResolve reads the tracked files the write audit compares before the transaction starts, because that read is async and cannot happen inside it.
- `session.resolve`: session.resolve with resume enqueues a session.turn job with resume: true, because the direct-session dispatcher owns both the resume handshake and the resumed conversation's idle turn queue.
- `createTurnQueue`: One live session handle has one turn queue that drains all persisted queued inputs; the handle's owner may close it only after the queue settles its done promise.
- `createTurnQueue sink`: The turn queue saves the session handle on agent events only while the queue is neither stopped nor settled, because a closing process's handle is stale and a rollback may have cleared its conversation.
- `createTurnQueue send`: For a session on a remote device, the turn first pulls the device's changes, then captures the checkpoint, then pushes to the device, so the checkpoint holds what the device changed since the last pull and the device receives that checkpoint.
- `createTurnQueue send`: The input is copied to the device before the turn is marked running, so a failed copy leaves the turn undelivered.
- `createTurnQueue send`: Codex reports the model once per process rather than on each turn, so a turn copies the session's reported_model when it has none of its own.
- `createTurnQueue drain`: drain settles the queue's done promise when the handle should close; for a direct conversation that goes idle without failure, it leaves the handle open and waits for further input instead.
- `createTurnQueue drain`: After a turn ends in a direct conversation, dropReadyAfterEndedTurn is called even if this turn completed, because an earlier turn of the same queue may have failed after the ready declaration.
- `createTurnQueue handoff`: queue.handoff stops an idle handle so that its held queued input is not sent to the old runtime process; the input is then held as a queued handoff for the next process.
- `createTurnQueue submit`: A steer is never injected into a running compaction turn: compaction turns skip the read-only and checkpoint preparation a user turn gets, so input arriving during compaction is queued as its own turn instead.
- `createTurnQueue submit`: Pending MCP app context is attached to a steer but removed only if the steer was delivered; a steer that ends up queued is sent later as its own turn and takes the context then.
- `createTurnQueue submit`: After a delivered steer, the app context is deleted only if it is still the same object that was sent; a context the interface replaced while the steer was in flight stays for the next turn.
- `createTurnQueue submit`: After a steer's send returns, its delivery is recorded only if the turn is still queued, because an interrupt may have cancelled it meanwhile.
- `heldElsewhere`: heldElsewhere fails the turn when the session is an in-place session and a process outside Pantheon holds its native session, since the live process would otherwise take the turn.
- `session spec project_roots`: project_roots in the session spec start with git: false and are filled in with the real git status only after this start holds the session (marked launching).
- `planner protection list`: When building the planner sandbox protection list, other workspaces or review folders that are, or contain, a project root are excluded, because protecting them would hide the project itself from the planner.
- `control instructions memory text`: Only sessions that have Pantheon memory tools get memory instructions: sessions allowed memory.propose get the full MEMORY_INSTRUCTIONS, sessions with only memory.context get MEMORY_READ_INSTRUCTIONS, and conductor sessions get none.
- `recordDeliveryHead`: The needs-you delivery alert is computed without git, so it drops ready_to_land only when the last delivery read found the branch at a head other than the reviewed one. The heads live in memory: after a restart the alert shows again until the next delivery read, and landing checks the head itself.
- `conductorInstructions main_agent_tools`: A conductor's instructions describe draw and the memory tools only for the groups its project's main_agent_tools turns on, and sessionAction and the MCP tool list read the same field; change all three together, or the model is told about a tool it cannot call.
- `resume start`: Before resuming a native session, process_identity and reported_model are cleared, so that a lost handshake cannot leave the old process identity as evidence about a new process.
- `launching`: The session is added to launching before the remote device is prepared, so a discard issued meanwhile waits for this start to finish.
- `session tools socket`: Pantheon session tools run in the local daemon; a runtime on a remote device reaches them through a Unix socket under the OS temp dir that SSH forwards.
- `remote launch spec`: For a remote device, the runtime is launched with a device-specific spec pointing at the device's own worktree, while the write audit and the turn queue keep using the local spec.
- `model reapply after start`: Saving the new handle writes the spec's model back to the session, so the model/effort the user chose while the process was starting is captured beforehand (chosen) and restored and applied to the runtime afterwards.
- `permission mode reapply after start`: If the permission mode changed while the process was starting, it is applied to the runtime after start; an adapter without setPermissionMode had already refused that change, so it is not reapplied there.
- `turn completion finally`: When a session's handle closes, dropReadyAfterEndedTurn runs so that, with the closing handle gone, the ready-dropped notice reaches the session as a turn of its own.
- `unconfirmedProcess`: unconfirmedProcess returns the leader process of a stop that could not confirm termination, reading its start time while it may still be running so later reconciliation can identify the same process.
- `finishTurn`: When the daemon shuts down, notices that never reached their session are kept (not failed) so the next start delivers them, unless a handoff is held, a stop is pending or requested, the session is a review, or it is closed.
- `finishTurn`: finishTurn still processes a confirmed close when the session has no active turns and no recorded process identity, because a confirmed stop ends the process even when the adapter no longer reports its identity.
- `finishTurn`: When a start failed without a handle, the session's process_identity is set from the stop receipt's unconfirmed process, since that evidence is all reconciliation has to go on.
- `finishTurn`: When an idle conversation's process closes with no active turn, finishTurn emits session.process_closed, because clients refresh only on events.
- `stopTurn`: stopTurn yields one microtask after finishing, so the queue completion woken by the cancellation does not race a close against the stop receipt.
- `releaseIdleConversations`: Releasing idle conversations closes their native processes; the next input to such a session resumes the native conversation.
- `withoutNativeConversation`: withoutNativeConversation clears the native conversation fields (native_id, last_cursor, event_namespace, reported_model, adapter_version, native_state_dir, native_fork); a fresh native start sets them again. In-place sessions refuse this because they keep the user's native session.
- `releaseIdleConversation`: Releasing a session's idle conversation closes its native process; the next input resumes the conversation.
- `stopConversations`: stopConversations retries pending stops off the tick path (not awaited) but registers the stop in ctx.completions so daemon shutdown still waits for the whole stop lifecycle; retries are spaced at least 1 second apart per handle.
- `stopConversations`: An idle conversation is released only when its session state is open; a running session has an input on its way to this process.
- `stopConversations`: After retrying stops, stopConversations yields one setImmediate so ready receipts can free their slots before dispatch, without waiting for the pending stop itself.
- `personalAgentFolder`: Work that needs a folder for a project without roots (such as listing runtime models) runs in personal-agent under the workspace root (or OS temp dir), created on first use with mode 0700.

## `src/setting-proposal.ts`

- `proposedInput`: A main agent may propose only the project_budget part of workflow.policy.set (budget is the one workflow setting it can propose); other proposed commands must fit their full input schema.
- `userOnlyValue`: A main agent's proposal may not set a gate command's timeout_ms, because the model is not trusted to write numbers; gate timeouts come only from the user.
- `proposeSetting before.inherited`: For a proposed project.sessionDefaults.set, the proposal's before snapshot stores under 'inherited' the defaults that apply while the project has no session defaults of its own; this is shown to the user but is excluded when approval checks whether the setting changed since the proposal.
- `fail`: When an approved setting proposal fails with a DomainError, fail() commits the proposal row as failed and returns the error as a result object instead of throwing, so the transaction is not rolled back; the command executor raises the error after the transaction ends.
- `prepareRespond`: For an approved project.gate.set proposal, prepareRespond runs the gate preparer, which reads the gate root's git state before the transaction because that read is async.

## `src/signals.ts`

- `gateSources`: gate_repeat and gate_flaky signal issues are listed only once opened_at is set; a repeated gate failure below its opening threshold is still counted but not listed.
- `routeNotices`: A gate signal notice is posted to the project's channel as a system message to the bots that subscribe to signals, else to the default bot; a project with neither gets no notice, and a removed project none.
- `routeNotices`: The wake limits and the budget apply to a signal notice as to any system message, so a flaky gate cannot wake a bot faster than its limit.
- `recordGateSignals`: recordGateSignals runs inside the transaction of the owning landing, which records its completed gate run together with the signals.

## `src/source-git.ts`

- `LITERAL`: userGit always passes --literal-pathspecs so paths given to git name files literally and are never interpreted as pathspec patterns (globs or magic).
- `remotes`: remoteOf caches each folder's origin URL lookup for the life of the daemon process; a changed origin is not seen until restart.
- `listedWorktrees`: listedWorktrees returns only worktrees that exist on disk, in git's order, so the main worktree comes first.
- `listedWorktrees`: listedWorktrees drops the bare repository entry (it has no files) and worktrees git marks prunable (their folder is gone).
- `listedWorktrees`: A locked worktree is never reported prunable by git even when its folder is gone, so listedWorktrees also checks that each path exists on disk.
- `sessionWorktrees`: sessionWorktrees maps the project's sessions to listed worktrees at their workspace path, excluding a worktree at the project's first folder (root) and removed workspaces.
- `UserGitResult`: UserGitResult.code is git's exit code when git exited on its own, otherwise the Node error code (for example a timeout or spawn error string), or null.
- `userGit`: userGit disables automatic maintenance (maintenance.auto=false, gc.auto=0) so a commit does not repack the user's repository while they wait.
- `userGit`: On a WSL automount (drvfs) folder, userGit sets core.autocrlf=input, core.checkStat=minimal and core.trustctime=false, because Windows git checks out CRLF and writes stat data that drvfs reports differently, which would otherwise show every file as modified.
- `userGit`: userGit passes SSH_AUTH_SOCK, GNUPGHOME and GPG_TTY in addition to the native env allowlist because commit signing and hooks may need the user's ssh and gpg agents.
- `userGit`: userGit ignores errors on the child's stdin, because git may exit before reading its input and break the pipe; git's exit status already reports that failure.
- `loggedFields`: loggedFields parses `git log -z` output whose format has `count` fields each preceded by %x00, followed by the --name-only file names; only NUL bytes frame records because commit messages and file names may contain any other byte, including newlines.
- `loggedFields`: In loggedFields, each record starts with an empty token; file names are never empty, so the next empty token ends a record's names.
- `loggedFields`: In loggedFields, git puts a newline before the first file name of a record, so that name's first character is stripped.
- `numstatFiles`: In `git diff --numstat -z` output only the first two tabs separate fields; the path may itself contain tabs, so the rest is rejoined.
- `numstatFiles`: In `git diff --numstat -z` output a rename has an empty path field and is followed by two NUL-separated tokens, the old and the new path; numstatFiles takes the new path.
- `changedSinceBase`: changedSinceBase returns every path a linked worktree changed since base, committed or not, including untracked files; the global excludes are passed in by the caller because checkpoint.ts imports source-git.ts and importing back would create a cycle.
- `changedSinceBase`: changedSinceBase runs git diff with --no-renames, because a rename reported as one path would hide its deleted source path.

## `src/sources.ts`

- `sourcing`: sourcing resolves all commit refs with one `git cat-file --batch-check` per root; the returned check is true when any of the refs it is given resolves (file inside a root, or commit found) in any root.
- `sourcing`: `git cat-file --batch-check` prints exactly one line per input line, and a missing or ambiguous name prints its input followed by 'missing' or 'ambiguous', so output lines map to inputs by index.
- `sourceReasons`: sourceReasons checks each reference separately: a file ref must be tracked at HEAD in a git root (or be a regular file in a root without commits) and its line number must not exceed the file's line count; a commit ref must name a commit in a root. The returned function gives the failure reason, or undefined when the ref resolves.
- `sourceReasons`: Paths containing a newline are left out of the `git cat-file --batch` input because they cannot be one line of batch input; such refs are reported as not tracked at HEAD.

## `src/step-diff.ts`

- `replacementHunk`: replacementHunk numbers lines relative to the recorded edit fragment (starting at 1), not the real file, because the surrounding file content is unknown at replay.
- `patchFiles`: patchFiles converts the apply_patch tool's '*** Add/Update/Delete File' sections and unnumbered @@ hunks into git diffs without reading any checkout, so hunk line numbers are synthesized sequentially.
- `stepFiles`: stepFiles validates each runtime edit tool's recorded input with the protocol schemas at replay time and returns no files for input that does not parse, before building any diff.

## `src/terminals.ts`

- `terminal kill`: Killing a terminal must also kill the shell's background jobs, which run in other process groups but share the shell's controlling tty; so kill collects every process on the shell's tty.
- `terminal kill`: Terminal kill finds the shell's jobs by matching the tty column of `ps -A -o pid=,tty=` instead of by session id, because macOS pgrep has no -s option and macOS ps reports no session id.
- `terminal kill`: In ps output a tty of '?' (Linux) or '??' (macOS) means no tty, as for an exited shell; terminal kill must never match processes on those values, or it would kill unrelated processes.
- `terminal kill`: Terminal kill sends SIGKILL to the negative pid (the whole process group the PTY started), because killing only the shell would leave its children alive.
- `terminal kill`: When killing processes on the terminal's tty, ESRCH (already gone) and EPERM (a job running as another user, e.g. under sudo) are ignored; other errors are rethrown.
- `Terminals.open`: A terminal opened for a session without a workspace starts in the project's first folder; the shell runs as the user's own unsandboxed shell.
- `Terminals.open`: A terminal cannot open in a worktree whose provisioning is not ready or which is removed, because a shell writing into the reserved folder before `git worktree add` breaks provisioning.

## `src/time.ts`

- `localDate`: localDate formats a Unix ms time as YYYY-MM-DD in the daemon's local time zone, not UTC.
- `midnight`: midnight returns the Unix ms of local midnight of the given time's day, shifted by `days`; on a day with no 00:00 (DST change at midnight) it returns that day's first instant.

## `src/timers.ts`

- `TimerHandler`: A timer handler that returns a time (Unix ms) keeps the timer pending and moves its due_at to that time; returning nothing marks it fired.
- `fireDueTimers`: fireDueTimers runs each due timer in its own rollback transaction and collects errors, rethrowing them (or an AggregateError) only after all timers ran, so one failing handler does not stop later timers or the rest of the tick.

## `src/trace-index.ts`

- `YIELD_FILES`: TraceIndex.run yields to the event loop (setImmediate) after every YIELD_FILES (200) files it examines, so a large scan does not block the daemon.
- `TraceIndexOptions.claudeHomes`: Each Claude home in TraceIndexOptions.claudeHomes is a Claude configuration directory whose projects/ subfolder holds the transcripts.
- `TraceIndexOptions.codexHomes`: Each Codex home in TraceIndexOptions.codexHomes holds its transcripts under sessions/.
- `TraceIndexOptions.nativeSessionsDir`: Pantheon's managed native history lives under nativeSessionsDir: <dir>/<project>/claude is a Claude home and <dir>/<project>/codex is a Codex home.
- `KnownRow`: A trace scan reads only the KnownRow columns for every file; the reducer state column is read only for a file that changed.
- `REDUCERS`: Only Claude and Codex native transcripts are parsed; a lane of any other runtime has no native spans.
- `TraceIndex`: TraceIndex is a disposable cache of spans read from native Claude and Codex transcripts: if it cannot be opened or was written by another PARSER_VERSION, the cache file and its WAL/SHM are deleted and rebuilt.
- `TraceIndex.placedFor`: TraceIndex.placedFor is the JSON of the project list that unassigned files were last placed against; unassigned files are re-placed only when it changes.
- `TraceIndex.pendingProbes`: TraceIndex.pendingProbes maps a file path to its 'size:mtimeMs' stamp at the last probe that found no metadata row; the file is not probed again until the stamp changes.
- `TraceIndex.revision`: TraceIndex.revision counts the changes indexed since this index object was opened; it is in-memory and not persisted.
- `TraceIndex.scan`: TraceIndex.scan discovers files and ingests them for at most budgetMs, stopping before the next chunk once over budget; scans are serialized through an internal queue.
- `TraceIndex.lanes`: TraceIndex.lanes returns a project's lanes with their spans ordered by earliest span start; from and to keep only spans starting between them, and laneKey restricts to that lane.
- `TraceIndex.subagentCounts`: subagentCounts returns a count for every indexed lane of the project, including 0 for a transcript with no subagent calls.
- `TraceIndex.toolInput`: toolInput returns the full, untruncated tool input retained by the native reducer, looked up only within the given project and lane.
- `TraceIndex.runtimeTools`: runtimeTools reads only cached tool spans: it does no discovery, parsing or raw transcript reads, so it is cheap to call on a request path.
- `TraceIndex.runtimeTools`: runtimeTools issues separate queries for tool/subagent spans and compaction spans so that SQLite can use the partial indexes spans_runtime_tools and spans_runtime_compaction, including on caches created earlier.
- `TraceIndex.runtimeTools`: Some spans have a null start because the reducer could only time them by their end; runtimeTools queries those by their end time instead.
- `TraceIndex.stats`: TraceIndex.stats reports the number of discovered files outside every project (lane 'unassigned') and, per transcript line type, how many lines the reducers skipped as unknown.
- `TraceIndex.unassignedRecords`: unassignedRecords lists main transcripts (files without parent_native_id, i.e. not subagent files) that belong to no project, with the cwd each was recorded in.
- `TraceIndex.importable`: importable lists main transcripts (no parent_native_id) in a project's external lanes (lane_key 'native:...'), newest first by mtime.
- `TraceIndex.release`: When a Pantheon session is deleted, release moves its transcript files and spans back to the external lane 'native:<runtime>:<parent or native id>' they came from.
- `TraceIndex.run`: A Pantheon session may record its native id after its transcript was already placed in an external native lane, so each scan moves such files and spans into the session's lane.
- `TraceIndex.run`: Files in the unassigned lane are placed again only when the project list (projects and their sessions) changed since the last placement.
- `TraceIndex.run`: Files left unprobed because the scan budget ran out are collected as deferred and do not count as done.
- `TraceIndex.run`: Subagent transcript files (in a 'subagents' folder) are probed after all other files, because a subagent file is placed in its parent's lane.
- `TraceIndex.run`: A subagent file whose probe is pending is not remembered in pendingProbes, because it also waits on its .meta.json, which changes neither the transcript's size nor its mtime.
- `TraceIndex.run`: Probed files are sorted so that files with a parent_native_id (subagents) are placed after main transcripts, since a subagent follows its parent's lane.
- `TraceIndex.run placed`: The placed map records lanes assigned during this scan by runtime and native id, so subagents placed later in the same scan can find their parent's lane.
- `TraceIndex ingest stored`: During ingest, stored holds the JSON of each span already in the cache, keyed by span id, so a chunk deletes and writes only the spans it removed, added or changed; stored is null when the file's span rows are rewritten from scratch.
- `TraceIndex ingest`: When a chunk contains no newline and the file has more bytes, ingest doubles the read length and retries, since a line longer than the chunk needs a longer read to reach its newline.
- `TraceIndex ingest`: Text after the last newline is an unfinished line; ingest stops there without consuming it, and the next scan continues from that offset.
- `TraceIndex ingest`: When the reducer emits several spans with the same id, only the last one is kept.

## `src/trace-time.ts`

- `laneEvents`: laneEvents gives each lane its own ordered share of events; allocationOf for one lane reads only that lane's share.
- `laneEvents`: An approval's events belong to every lane named by the session_id of any of its approval.requested events.
- `allocation codex unplaced`: When summing Codex trace time, an unplaced duration-only child operation is skipped if a measured parent call of the same turn encloses its time, because Codex associates inner executions by time and the parent's measured duration already includes the child's.
- `allocation parent cuts`: Native subagent turns sit as container spans between the spawning tool call and the subagent's operations, so when cutting child time out of a parent, a child whose direct parent is a turn span is attributed to that turn's parent call.

## `src/trace-view.ts`

- `FRESH_MS`: The daemon scans native transcripts at least every FRESH_MS (2000 ms) and announces what changed, so a trace query skips its own scan when the last complete scan finished less than FRESH_MS ago.
- `TURN_REACH_MS`: Trace queries assume a turn lasts less than TURN_REACH_MS (24 hours) and read spans that far beyond each window edge, so a turn crossing the edge is read with its spans; a longer turn would lose spans.
- `LOGS_KEPT`: LOGS_KEPT (16) is how many commit histories, keyed by root and since, the in-memory log cache keeps; the oldest entry is evicted first.
- `MergedLane.turns`: MergedLane.turns is ordered by start time; placer relies on this ordering for its binary search.
- `MergedLane.spans`: Every non-turn span in MergedLane.spans has its turn field pointing at one of the lane's turns.
- `traceProjects`: traceProjects passes every project (roots, workspace paths, sessions with native ids) to the trace index, because placing a transcript in the project that owns it needs all projects, not only the queried one.
- `scan`: Trace queries first index native transcripts for at most SCAN_MS (300 ms) and then read whatever is indexed, so results may be partial while a scan is incomplete.
- `firstIndex`: firstIndex is a binary search; it is correct only for a test that, once true for an item, stays true for every later item.
- `placer`: placer assigns a span time to a turn: the first turn whose interval contains it, otherwise the latest turn started before it, otherwise the lane's first turn.
- `placer`: Because turns are ordered by start, the turns started before a given time form a prefix of the list, which placer finds by binary search.
- `placer`: placer keeps a running maximum of turn end times (open turns count as infinite); the first containing turn is the first index whose running maximum reaches the time.
- `projectLanes`: projectLanes returns one lane per session of the project (its turns, tool calls and native spans), followed by the external native lanes, sorted by first turn time; with laneKey it builds only that lane.
- `projectLanes`: Without a pre-read event set, projectLanes reads tool events from TURN_REACH_MS before the window to TURN_REACH_MS after it, widened to cover the full span of every turn that overlaps the window (unbounded if such a turn has not ended), so a turn crossing the window edge keeps all its tool calls.
- `projectLanes`: A steer turn that never reached turn.running on its own was delivered into the running turn, so it is not shown as a separate turn in the trace.
- `projectLanes`: In the trace, a turn that never ran gets zero tokens; a turn that ran but has no usage, or whose tokens are unreported, gets no tokens field because its spend is unknown.
- `projectLanes`: A native subagent's turn span is attached under the tool call that spawned it: a native span whose parent is a native turn takes that turn's parent (the spawning call) as its parent.
- `statsOf`: statsOf counts only spans whose time falls inside the window; a turn crossing the window edge keeps spans outside it in the lane, but those are not counted.
- `projectCollab`: A session.opened event without runtime is a purpose-only opening event and does not identify a model selector, so it does not seed the session's model for detecting model changes.
- `cacheReadShare`: cache_read_share is cache-read tokens divided by input tokens, taken only from turns that report cache reads; it is omitted when that input total is 0.
- `traceTime`: traceTime summarizes only already indexed observations; a chart read never triggers a transcript scan.
- `logs`: The commit history cache is keyed by root and since, and an entry is reused only while the hash of the tips it was read from (rev-list --all --no-walk) stays the same.
- `rootCommits`: rootCommits returns the commits of a root since a time (commit time in Unix ms), or null when the root is not a Git repository.
- `rootCommits`: Commit history for the heatmap excludes refs/pantheon/*, because checkpoints and landing candidates stored there are not project history.
- `rootCommits`: The tips hash covers every ref git log --all starts from, which includes the detached HEAD of each session worktree, so the cache is invalidated when any of them moves.
- `projectHeatmap`: For heatmap commit attribution, each commit sha named in a span is mapped to the first lane naming it, in lane and span order.
- `projectHeatmap`: Commits mentioned in Bash tool output are named by an abbreviated sha, so heatmap attribution matches commit prefixes of every abbreviation length seen.

## `src/turn-usage.ts`

- `TurnInputTokens`: TurnInputTokens.ended_at is the Unix ms of the turn's first end event; a turn whose usage is marked tokens_unreported counts as 0 input tokens.
- `turnInputTokens`: turnInputTokens returns input tokens of the project's turns whose end event is after since (and before until when given), oldest first; a turn counts only once it has ended, at which point its usage covers the whole turn.

## `src/usage-report.ts`

- `foldUsage carryIn`: With clipTurnTime, foldUsage also selects turns that started running before the window and ended after it (or are still active), because a turn spanning both edges has no lifecycle event inside the window.
- `foldUsage`: foldUsage selects candidate turns by their activity inside the window, then reads each turn's full lifecycle events regardless of the window to recover queued, start and end times across both window edges.
- `foldUsage`: A helper turn may have no session_id on its row: its queue record names only its purpose, but its runtime agent.* events name both turn and session, so foldUsage finds the session from the first such event.
- `foldUsage`: A steer can end at delivery without a turn.completed event, so a delivered or failed delivery receipt is used as its end; for a running send, the delivery receipt is only a receipt and does not end the turn.

## `src/user-config.ts`

- `readUserConfig`: The user configuration file `<dir>/config.json` is deliberately read from disk on every call with no caching, so hand edits take effect without a daemon restart; a missing directory or missing file is treated as an empty configuration, while an unparseable file is an `invalid_user_config` error.
- `runtimeConfig`: A runtime's configured `binary` and `args` are optional; when they are absent the runtime is started from the binary found on PATH.
- `sessionDefaults`: Session defaults come from the project first, then from the global project_defaults; when both are absent the function returns undefined, which means the session composer applies its own built-in default rather than an empty one.
- `writeUserConfig`: writeUserConfig shallow-merges the patch into the raw JSON of config.json and writes that merged object, not the schema-parsed result, so keys the schema does not know and the user's key order survive the write; it only uses the schema to validate.
- `backendList`: Listing backends must never read a keychain-stored API key, because reading the macOS keychain may pop an authorization prompt for the user; only env-var keys report key_present.
- `backendKey`: Errors about a missing backend API key name only where the key was looked up (env var name or keychain service), never the key value, so secrets do not leak into error messages or logs.
- `backendKey`: When reading a backend key from the keychain fails, the error thrown by the keychain tool is deliberately discarded and replaced by our own message, because the tool's message may quote the keychain item and leak it.

## `src/validation-executor.ts`

- `runValidationCommand`: After a validation run is stopped (timeout or cancel), its stdout/stderr pipes are force-destroyed after one second, because a descendant that started its own session survives the process-group kill and can hold the pipes open, and the run only settles when the pipes close.
- `runValidationCommand`: When a validation command's process closes, the process group is stopped even if the leader exited successfully, so ordinary background children that closed their stdio are reaped; processes that deliberately detached into their own group are not reached and are reported as descendants 'unconfirmed'.

## `src/workbench-merge.ts`

- `mergeRequest`: A bot merges only a session it directs and may set neither allow_gate_change nor allow_shared_paths, so the checks that hold a bot's merge for the user stay in force.

## `src/workflow-policy.ts`

- `ownPolicySettings`: A stored workflow policy with no `overridden` list was written before global policy values existed, so every inherited setting it holds counts as the project's own setting; retired settings are dropped on read and a legacy `gate_on_fail: handback` is read as `stop`.
- `checkPolicyDefaults`: runtime_parallel keys are validated against the static catalog of supported runtimes (native runtimes plus ACP profiles), not against the adapters installed on this machine, so a policy may name a supported runtime that is currently uninstalled.
- `writePolicy`: In a stored workflow policy, only the settings listed in `overridden` are the project's own; the other stored setting values are just a snapshot of what the project inherited at write time and must not be read as overrides, since the live value comes from the global defaults.
- `workflow.policy.set`: Changing a project's token budget keeps the original budget's `since` timestamp, so spending keeps counting from when the first budget was set; only clearing the budget (null) and setting a new one restarts the count.

## `src/workspace-files.ts`

- `workspaceRoot`: Project roots and workspace paths are stored already resolved, so if a workspace root's realpath no longer equals its stored path, a symlink was planted there afterwards; file reads refuse such a root instead of following it, which stops a session from redirecting reads outside its workspace.
- `openedDirectory`: Directory listing reads the directory through a path that names the already-open file descriptor rather than the original pathname, so a rename or symlink swap after the open-time check cannot redirect the listing to another directory.
- `openedDirectory`: On macOS an open directory fd is reached as /.vol/<dev>/<inode>, because macOS /dev/fd entries cannot be read as a directory; Linux uses /proc/self/fd/<fd>.
- `filesRead`: filesRead opens files with O_NONBLOCK because opening a FIFO without it blocks until a writer appears, which would hang the daemon before the isFile check could refuse the FIFO.
- `sessionToolImage`: A session tool image is served only if an agent.tool.completed event of that same session records the image hash; looking it up through the event, rather than reading the content-addressed blob by hash directly, keeps a caller from reading arbitrary stored blobs by guessing hashes.
- `READ_BATCH`: Symbol search reads up to 64 source files concurrently, but still processes results and rethrows read errors strictly in git listing order, so results and the first error reported are deterministic.
- `SOURCE_LIMIT`: Symbol search skips source files over 1 MiB, which are usually generated; this caps the memory one read batch can hold at about 64 MiB.
- `symbolsSearch`: symbolsSearch is deliberately not async: permission and workspace-root errors throw synchronously to the caller, while an error reading one file only rejects the returned promise when the search reaches that file.
- `workspaceSymbols`: Symbol search prefilters each file with a case-insensitive regex of the query before line-by-line matching; this is safe because declared names are ASCII word characters, so any file declaring a matching name contains the needle up to ASCII case.
- `workspaceSymbols`: Symbol search reads at most the size measured by fstat (not readFile), so a file that keeps growing during the read cannot push memory past the 1 MiB source limit.

## `src/workspace-removal.ts`

- `writerTempDirectory`: A session's private temp directory is named pantheon-<first 12 chars of the workspace id> directly under the real os.tmpdir() to keep the path short, because test suites run in the session create unix sockets under TMPDIR and macOS caps unix socket paths at 104 bytes.
- `removeWorkspace`: removeWorkspace runs git commands asynchronously outside any store transaction and opens its own short transactions; it must not be called from inside a store transaction.
- `removeWorkspace`: When a second removal job arrives for a workspace whose removal is already running, it joins the running promise without being marked done; it stays pending and the next job tick sees the workspace already removed and marks it done.
- `removeOnce`: A workspace removal job is left pending, not done, while the workspace's provisioning is queued or running, so a worktree is never removed while provisioning may still be writing into it; a later tick retries.
- `removeOnce`: Workspace removal resolves the path through its existing ancestors because the worktree folder may already be gone from an earlier removal attempt whose completion was never recorded (for example after a crash).
- `removeOnce`: A worktree whose session was merged is removed only if its HEAD still equals the to_sha of the session.merged event; if the worktree got new commits after the merge (or HEAD cannot be read) it holds work that did not land and is kept.
- `removeOnce`: Worktrees of a repository on a WSL-mounted Windows drive are locked during provisioning, and git worktree remove refuses a locked worktree, so removal unlocks them first.
- `removeOnce`: Workspace removal uses git worktree remove rather than deleting the folder, because it also clears the metadata of a worktree folder deleted by hand without touching other worktrees; --force is passed only for unmerged sessions, so a merged worktree with changed or untracked files is refused and kept.
- `removeOnce`: When provisioning failed or was cancelled before populating the reserved worktree folder, git refuses to remove it, so removal rmdirs it directly, but only if it is still the same directory (dev and inode match the recorded directory_identity) and empty.
- `removeOnce`: If rmdir of a failed provisioning's reserved folder fails, the folder was populated or replaced since the reservation, and it is deliberately left in place rather than deleted.
- `removeOnce`: A linked worktree's checkpoint refs are stored in its source repository, so removing the worktree folder does not delete them and they must be deleted separately.
- `removeOnce`: After the async git work, the workspace row must be read again inside the final transaction because it may have changed while git ran; updating from the earlier snapshot would fail the revision check or overwrite newer fields.

## `src/workspace-stale.ts`

- `sizes`: The worktree size cache is keyed by workspace id; its `at` is the Date.now() ms when the last measurement started (not finished), and the previous size_bytes keeps being reported while a new measurement is pending, so the size shown can be up to one refresh interval old.
- `directoryBytes`: Worktree disk sizes are logical file bytes summed via lstat (symlinks count as the link itself, targets are not followed), not allocated disk blocks, so they can differ from du output.
- `directoryBytes`: Worktree size measurement runs in the background, so a prune or manual deletion can remove files mid-walk; a vanished path counts as zero bytes instead of failing the measurement.
- `prepareStalePrune`: workspace.prune_stale does its git work asynchronously outside store transactions in a prepare step, and only then returns the handler that reports the removed count.
- `prepareStalePrune`: Session worktrees use detached HEADs, so pruning one could make its commits unreachable; before pruning, a HEAD that no branch or tag contains is saved under refs/pantheon/archive/<workspace id>, and a worktree whose HEAD cannot be read, checked, or archived is kept.

## `src/workspace.ts`

- `WorkspaceRegistration.id`: WorkspaceRegistration.id is passed only when a git ref named after the workspace id was already written before registration, so the registered workspace must reuse that id; otherwise a fresh id is generated.
- `registerWorkspace`: registerWorkspace must be called inside a store transaction owned by the caller, after the caller has checked project access and has already determined asynchronously (gitFolderAsync) whether the source is a git checkout, passing that result as sourceGit.
- `registerWorkspace`: A linked worktree may only be created from a source whose .git is a real directory; when the source is itself a linked worktree, a submodule, or uses a separate git dir, its metadata lives elsewhere, where the sandbox and the worktree read checks cannot name it, so it is refused with source_metadata_unsupported.
- `registerWorkspace`: The worktree folder is reserved synchronously with mkdir inside the registration transaction, and git worktree add runs only later in the provisioning job after this metadata has committed.
- `registerWorkspace`: If the registration transaction rolls back, only the reserved worktree folder is removed, with rmdir and only while it is still the same inode; rollback never recursively deletes, so files that arrived in the folder are preserved.
- `registerWorkspace`: If the rollback rmdir of a reserved worktree folder fails, something has been written into or replaced the folder, and it is deliberately left in place.
- `registerInPlaceWorkspace`: There is exactly one in_place workspace row per folder of the user's own checkout, shared by every session adopted there; it is never marked removed, because the unique path index also covers removed rows and a removed row would block re-registering the folder. Registering it creates and provisions nothing, and the caller must own the transaction and have checked project access.
- `cancelProvisioning`: cancelProvisioning must run inside a caller-owned transaction and only after the caller has checked that the workspace is currently provisioning, since it dereferences workspace.provisioning without checking.
- `workspaceReadAccess`: workspaceReadAccess authorizes once up front and returns a git runner that re-runs authorization and re-checks the .git pointer before every spawn; git is undefined while the workspace is not ready or has no local .git, which callers must treat as no git data rather than an error.
- `workspaceReadAccess`: A workspace's .git is inspected with lstat and never followed, because linked or symlinked git metadata can point outside the authorized workspace and let a read escape it.
- `workspaceReadAccess`: A worktree's .git pointer file is accepted only if it names exactly <real source>/.git/worktrees/<worktree folder name> and that folder is a real directory; any other gitdir is refused as non-local metadata.

## `src/wsl-mount.ts`

- `onWslAutomount`: The WSL automount root also contains WSL's own mounts such as wsl and wslg, so a path counts as being on a Windows drive only when its first segment under the root is a single letter.

## `src/folder-changes.ts`

- `sharedFolderPaths` recovers a deleted session’s opening workspace and last title from events. `observe` can skip multiple discarded entries after an amend or reset. `folderDirtyPaths` compares the working files against HEAD even when the index contains a different version.

## Delivery admission

- A linked range review uses the assigned reviewer and fixed refs, with a confirmed merge base and head. Session-scoped filters, delete filters, partial paths and fallback runtimes are unavailable to that route. An oversized prompt is refused before allocating reviewer turns.
- `prepareBranchLanding` admits a linked candidate only after the latest matching whole-range review passes. The row saves the particular review ID, source head and target SHA. The gate checks the candidate, and the landing flow rechecks the delivery's source and target refs before the final move. Recovery can recognize a previously gated candidate already present at the target.

## Delivery review dispatch

A direct user command authorizes one whole-range review by the delivery's assigned reviewer for an exact contract version, merge base and head. A queued authorization survives closing the renderer and restarting the daemon. At admission and when the review is prepared, the daemon checks the contract, commit range, reviewer availability and project concurrency limit. The default limit for queued delivery reviews is one active session per reviewer in that project. A user may cancel a queued authorization with its current revision.

The review transaction records the authorization and review ID together. The daemon uses the authorization ID for both command identity and idempotency. A dispatched receipt means the review and reviewer turn exist locally. The native delivery receipt and its timestamp are tracked separately. An ambiguous send or restart during unconfirmed execution leaves the dispatch unknown and requires a new user authorization to start another review.

## Commit watches and delivery attention

- A committed watch binds a direct user's limited authority to the current accepted writer handoff, signed contract, repository, branches, base source and target, assigned reviewer and expiry. The daemon's bounded local Git poll captures the first qualifying tip it observes. A later poll can skip intermediate commits. Git ancestry alone cannot attribute authorship.
- The watch consumption and creation of its linked review dispatch occur in one transaction. The same range review path rereads the watch, its writer and the exact target and source commits. A user can withdraw an armed watch or its still queued dispatch. A successful receipt states the attempt and its scope.
- Delivery attention is derived from durable handoff, watch, dispatch, review and landing state. The user sees at most one current item per delivery. The item's identity binds the exact attempt and decision, and the read command checks the current revision. A passing review in the inbox offers a link to check landing conditions. The delivery read still checks current Git and gate requirements.
- The budget boundary and earliest terminal use follow SQLite event order, including events within a single millisecond. Raising a budget preserves the original start. Clearing and re-enabling starts a new period. Reported input tokens are the budget measure. Incomplete historical usage pauses automatic admissions.

## Project review context experiment

- `reviewExperimentContext` enrolls an authorized follow-up review after a rejection or unresolved blocker on a different commit of the same signed delivery contract. Allocation uses the experiment, delivery ID and contract version. It is stable across attempts. The candidate arm receives bounded previous findings followed by the regular prompt and the current full diff. The control receives the regular prompt and still records its exposure.
- `projectReviewExperiments` counts the first exposure per delivery and contract in each experiment. It measures observed review results, gates attributed to that exact review, and reported tokens with an explicit sample denominator. Stopping affects future requests and retains observed receipts. Adoption remains a human decision.
- `projectDeliveryBrief` lets a personal key read a bounded delivery projection for one named project. It carries responsibility, status, dispatch references and commit IDs. The underlying contract text, repository paths, native prompts and command authority remain scoped to their existing interfaces.

## Verified review strategy adoption

- The same bounded prior-findings routine builds an experimental treatment and the adopted review context. A new treatment review stores the strategy implementation, context and prepared prompt digests. The implementation digest is the hash of the strategy version name (`prior_findings_v1`), not of compiled function text, so it is the same in every build; a change to the routine ships under a new version name. The session send boundary stores the actual outbound input digest. A source used for verification must also have a matching completed review, delivered turn and reported reviewer identity.
- The evaluator reader validates a registered canonical root, readback check configuration and an independently Ed25519-signed receipt. It requires an approved issuer declared outside projects and workspaces. The configured issuer fingerprint is pinned for the daemon lifetime. Original source evidence, scope and live signed receipt are checked again at each application.
- A user authorizes exact verified evidence, a time limit and a maximum reservation count. The review and reservation commit together. The native send boundary rechecks the reviewer, budget, certificate and adoption. If the authorization is stale or has been revoked, it restores the verified ordinary prompt and saves a skipped receipt. It updates both the stored input artifact and the dispatched input digest.
