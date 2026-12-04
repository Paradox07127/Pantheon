# 0002 packages/protocol: decisions moved out of comments

Status: accepted, 2026-11-30

These decisions were comments in `packages/protocol` until ADR 0001 removed comments from production code. Each section is a source file under `packages/protocol/`; each entry starts with the symbol it constrains.

## `src/bridge.ts`

- `BridgeResult`: Desktop IPC results are wrapped in BridgeResult carrying the daemon's error code because a rejected ipcRenderer.invoke keeps only the error message. The code protocol_mismatch means the web page and the daemon speak different protocol versions.
- `BridgeResult.error.stack`: BridgeResult error.stack is where the daemon threw the error, limited to its first 15 stack lines.
- `DaemonInfo.data_dir`: DaemonInfo.data_dir is the daemon's data directory, which holds control.sqlite and the native session transcripts (native-sessions).
- `BoardSnapshot`: BoardSnapshot is the response of GET /v1/board; when the request passes project_id, every table in it holds only that project's rows.
- `BrowserRequest`: A BrowserRequest is a session's browser tool call that the desktop window must answer with a browser.result command.
- `BrowserRequest.url`: BrowserRequest.url is present only for the open action; read and screenshot act on the current page.
- `EventFrame`: EventFrame lists the frames of /v1/events/ws as the daemon sends them, plus a 'closed' frame that the bridge itself adds when the socket ends; the daemon never sends 'closed'.
- `EventFrame browser.request`: A browser.request frame is sent only to the last subscription that asked to answer browser requests, so only one desktop window answers each request.
- `TerminalFrame`: A terminal stream delivers output bytes with the replay first, then exactly one final frame: the process exit code, or closed when the stream ended without an exit code.
- `FileRef`: A FileRef is a file a model named; a relative path is resolved first against base and then against the project's folders.
- `AppIconColour`: The pantheon (temple) app icon shape exists only in travertine, black and white; the other colours exist only for the monad and sigma shapes.
- `ShellPrefs`: ShellPrefs are per-machine settings of the desktop shell, stored by the desktop app on that machine rather than in the daemon.
- `ShellPrefs.app_icon`: ShellPrefs.app_icon changes only the icon the running app shows in the Dock or taskbar; the installed package's own icon is always pantheon-travertine.
- `ShellPrefs.voice_engine`: ShellPrefs.voice_engine is the absolute path of a voice engine executable, null meaning the built-in engine. Because the shell executes this file, only chooseVoiceEngine (a native file dialog) may set a path; a page may only clear it to null.
- `ShellPrefs.mini_window`: ShellPrefs.mini_window shows the mini window, a bar kept above other apps' windows; it is set only through setMiniWindow, not through setShellPrefs.
- `VoiceEvent`: A voice engine reports one VoiceEvent per output line; a final or an error event ends the recognition.
- `UiLocaleChoice`: The UI locale choice 'system' follows the preferred languages of the operating system or browser instead of a fixed language.
- `WindowSnapshotSource.name`: WindowSnapshotSource.name is the window's title, or its app's name when the window has no title.
- `WindowSnapshotSource.thumbnail`: WindowSnapshotSource.thumbnail is a small PNG of the window encoded as a data URL.
- `DesktopBridge.locale`: DesktopBridge.locale holds the saved language choice and the language it resolves to, available synchronously before the page renders.
- `DesktopBridge.setLocale`: DesktopBridge.setLocale saves the choice, rebuilds the native menus and reloads the window.
- `DesktopBridge.lastCrash`: DesktopBridge.lastCrash returns this window's last renderer crash once; the first call after a crash consumes it and later calls return null.
- `DesktopBridge.crashPage`: DesktopBridge.crashPage is set when the app reloaded this page after a renderer crash to draw only the crash page; it is read before the page renders, and a later reload draws the whole app again.
- `DesktopBridge.exportDiagnostics`: DesktopBridge.exportDiagnostics asks for a destination in a system save dialog and writes all files of the log folder there concatenated into one text file; it returns null when the user cancels.
- `DesktopBridge.pathForFile`: DesktopBridge.pathForFile returns the absolute path of a dropped file or folder synchronously, without an IPC round trip.
- `DesktopBridge.subscribe`: DesktopBridge.subscribe returns the function that ends the subscription; passing browser: true asks for browser.request frames, so this window becomes the one that answers browser tool calls.
- `DesktopBridge.terminalSubscribe`: DesktopBridge.terminalSubscribe streams a terminal already opened with terminal.open; calling the returned function ends only the stream and leaves the terminal process running.
- `DesktopBridge.chooseDirectories`: DesktopBridge.chooseDirectories returns every folder picked; an empty list means the user cancelled the dialog.
- `DesktopBridge.browseDirectory`: DesktopBridge.browseDirectory lists the subfolders of a folder (`~` means the home folder), visible ones first, each group sorted by name, at most 2000 entries; it fails with not_a_directory when the path is not an existing folder.
- `DesktopBridge.chooseFiles`: DesktopBridge.chooseFiles uploads the files the user picks as project attachments; an empty list means the user cancelled.
- `DesktopBridge.listWindowSnapshots`: DesktopBridge.listWindowSnapshots returns other apps' windows with thumbnails; while macOS withholds screen recording permission from the app it returns permission 'denied' with no windows instead of failing.
- `DesktopBridge.snapshotWindow`: DesktopBridge.snapshotWindow captures the chosen window at full size (not the thumbnail) and uploads it as a PNG attachment of the project.
- `DesktopBridge.editors`: DesktopBridge.editors lists installed editors; selected is null when no editor is installed.
- `DesktopBridge.chooseEditor`: DesktopBridge.chooseEditor fails with error code editor_unavailable when the given editor id is not installed.
- `DesktopBridge.terminals`: DesktopBridge.terminals lists installed terminal apps; selected is null when none is installed.
- `DesktopBridge.chooseTerminal`: DesktopBridge.chooseTerminal fails with error code terminal_unavailable when the given terminal id is not installed.
- `DesktopBridge.chooseBrowser`: DesktopBridge.chooseBrowser saves an installed browser id; passing null restores the system default browser.
- `DesktopBridge.chosenBrowser`: DesktopBridge.chosenBrowser returns the saved browser id; null means the system default browser is used.
- `DesktopBridge.browserRead`: DesktopBridge.browserRead returns the page's url, title and visible text, with the text cut to at most BROWSER_TEXT_LIMIT characters.
- `DesktopBridge.browserCapture`: DesktopBridge.browserCapture returns the page's url, title and a PNG screenshot scaled down so it fits in a command payload.
- `DesktopBridge.visualServe`: DesktopBridge.visualServe serves a visual page offline: by default it may load nothing from the network, and each https origin listed in hosts may then supply any kind of request.
- `DesktopBridge.appServe`: DesktopBridge.appServe serves an MCP App page on its own pantheon-app origin, isolated from the app, with a content security policy built from csp, and resolves to the page URL.
- `DesktopBridge.openLink`: DesktopBridge.openLink opens only http, https or mailto links, in the selected browser; any other scheme fails with link_refused.
- `DesktopBridge.openFile`: DesktopBridge.openFile opens only files inside the project's folders, with the given editorId or else the selected editor.
- `DesktopBridge.notify`: DesktopBridge.notify shows a system notification, without sound when silent; clicking it brings the Pantheon window forward and passes target to onNotificationClick listeners.
- `DesktopBridge.setBadge`: DesktopBridge.setBadge shows count on the Dock icon and beside the tray icon, with 0 clearing it; the main window also passes up to 5 waiting sessions, which the macOS Dock menu lists (more than 5 is rejected).
- `DesktopBridge.keepAwake`: DesktopBridge.keepAwake prevents app suspension only while enabled is true and running (the number of running sessions) is greater than 0.
- `DesktopBridge.zoomFactor`: DesktopBridge.zoomFactor sets the page zoom to one of 0.9, 1, 1.1 or 1.25 and persists it for this machine; called without a factor it only reads, and it always returns the current zoom.
- `DesktopBridge.setMenuShortcuts`: DesktopBridge.setMenuShortcuts rebuilds the application menu with keys written in aria-keyshortcuts notation; a menu action left out keeps its default shortcut.
- `DesktopBridge.setTitleBarTheme`: DesktopBridge.setTitleBarTheme reports the page's dark flag and colours as #rrggbb: color and symbolColor paint the window control buttons that Windows and Linux draw over the top bar, and background fills every window before its page draws.
- `DesktopBridge.ready`: DesktopBridge.ready tells the app that this window's first content has painted; a window the app kept hidden until then is shown at that point.
- `DesktopBridge.popupAppMenu`: DesktopBridge.popupAppMenu takes x and y in the page's CSS pixels, not screen pixels.
- `DesktopBridge.popupMenu`: DesktopBridge.popupMenu pops a native menu at the pointer and resolves to the picked item's id, or null when the menu closes without a pick.
- `DesktopBridge.openWindow`: DesktopBridge.openWindow opens the session or project in its own window, or focuses the window already showing it instead of opening a second one.
- `DesktopBridge.showInMainWindow`: DesktopBridge.showInMainWindow shows and focuses the main window and delivers place to the main window's onShowInMainWindow listeners, which do the navigation.
- `DesktopBridge.onNewWindowRequest`: The menu's New Window action is delivered to the main window through onNewWindowRequest, and the main window then opens its current project in a project window.
- `DesktopBridge.onQuitRequest`: When the user requests quit, the main window's onQuitRequest listener decides: it must call confirmQuit to quit, and doing nothing cancels the quit.
- `DesktopBridge.setPopoverHeight`: DesktopBridge.setPopoverHeight clamps the tray popover height to 120-480 CSS px (scaled by the page zoom); only the popover window may call it, others get a forbidden error.
- `DesktopBridge.revealMain`: DesktopBridge.revealMain shows and focuses the main window, delivers the optional menu action to it, and hides the tray popover.
- `DesktopBridge.appFocused`: DesktopBridge.appFocused reports whether a Pantheon window other than the tray popover has focus; the popover's own focus does not count.
- `DesktopBridge.setMiniWindow`: DesktopBridge.setMiniWindow shows or closes the mini window and persists the choice for this machine.
- `DesktopBridge.setShellPrefs`: DesktopBridge.setShellPrefs saves only the settings given, applies them immediately, and returns the complete settings.
- `DesktopBridge.voiceAvailable`: Voice input is available when the voice_input setting is on and an engine exists: the user-set engine, or the built-in engine, which exists only on macOS 26 and later.
- `DesktopBridge.voiceStart`: DesktopBridge.voiceStart starts speech recognition in the given locale and cancels any recognition already running; the listener receives its VoiceEvents.
- `DesktopBridge.voiceStop`: DesktopBridge.voiceStop ends the recording; a final or an error event always follows.
- `DesktopBridge.voiceRetry`: DesktopBridge.voiceRetry recognizes the last recording again and is meant only after that recognition ended in an error.
- `DesktopBridge.openPrivacySettings`: DesktopBridge.openPrivacySettings opens the system privacy pane for microphone, speech recognition or screen recording, and works only on macOS.
- `DesktopBridge.chooseVoiceEngine`: DesktopBridge.chooseVoiceEngine lets the user pick an executable in a system dialog and makes it the voice engine; it returns null when the user cancels. It is the only way to set an engine path.
- `DesktopBridge.addRecentProject`: DesktopBridge.addRecentProject adds a project's root folder to the system's recent items: Open Recent on macOS and the jump list on Windows.
- `DesktopBridge.openAtLogin`: DesktopBridge.openAtLogin returns whether the system opens the app at login, or null where the system keeps no login items for the app (Linux).
- `DesktopBridge.setOpenAtLogin`: DesktopBridge.setOpenAtLogin returns whether the app is now set to open at login, which can differ from the requested value if the system refuses.
- `DesktopBridge.systemAccent`: DesktopBridge.systemAccent returns the system accent colour as #rrggbb, or null where the system has no accent colour.
- `DesktopBridge.onSystemAccent`: DesktopBridge.onSystemAccent calls its listener whenever the accent colour may have changed, so the value can repeat; it returns the unsubscribe function.

## `src/change-story.ts`

- `storySubmissionMatchesDomain`: The unused constant storySubmissionMatchesDomain is a compile-time assertion: it fails type checking when the zod storySubmission schema and the domain StorySubmission type stop describing the same object, so it must not be removed as dead code.
- `DiffHunk.id`: DiffHunk ids are `H1`..`Hn` numbered in patch order and are deterministic: the same from_sha..to_sha range always yields the same ids, so stories can refer to hunks by id.
- `DiffHunk.text`: DiffHunk.text is the hunk body with each line keeping its ' ', '+', '-' or '\' diff prefix, lines joined by '\n' (the @@ header is not included).
- `LandingDiffFile.additions`: LandingDiffFile.additions and deletions are null for a binary file, where git reports no line counts; 0 means a text file with no lines added or deleted.
- `LandingDiff`: A LandingDiff is the committed change that one landing item or one commit range brought into its source branch, between from_sha and to_sha; uncommitted work is not part of it.
- `LandingDiff.hunks`: When LandingDiff.truncated is true, hunks is empty rather than a partial list; only the file list is available.

## `src/memory.ts`

- `retiredQueryFilters`: The memory directory and graph queries still accept the retired task and plan filters (task_id, lead_session_id, project_only, origin, milestone_id) so older clients do not fail strict validation; the values are ignored.
- `dropRetired`: Retired memory query filters are stripped in the schema transform, before the handler runs, because the next-page cursor hashes the parsed input; keeping them would make cursors differ between clients that send them and clients that do not.
- `memoryGraphSchema.kind`: The memory graph `kind` filter selects which memory and source node kinds are drawn and is applied before the max_nodes cap, so filtered-out kinds do not consume the node budget.
- `memoryGraphSchema.keep`: The memory graph `keep` id names a memory that is placed ahead of the node cap so it is never cut, provided it passes the other filters.
- `memoryInputSchemas['memory.related']`: memory.related and the other session-tool command schemas must stay plain zod objects without refinements or transforms, because the session tools omit bound fields such as project_id from the schema and zod forbids omit on refined schemas.

## `src/paths.ts`

- `module`: The data-directory and file helpers live in paths.ts, not in the protocol index, because the web bundle imports the protocol index and cannot load node:os or other Node built-ins.
- `defaultDataDirectory`: The daemon data directory's parent holds Pantheon's other folders, so on Linux the data directory is $XDG_DATA_HOME/pantheon/data (or ~/.local/share/pantheon/data), never XDG_DATA_HOME itself.
- `defaultDesktopUserDataDirectory`: On Windows the default desktop userData folder is %APPDATA%/Pantheon Desktop, which mirrors Electron's own appData location for the app.
- `replaceFile`: replaceFile writes to a uniquely named temporary file beside the target and renames it over the target, so a failed or interrupted write never leaves a partially written file; do not simplify it to a direct write.

## `src/workflow-tools.ts`

- `workflowInputSchemas['review.verdict']`: review.verdict is accepted only from reviewer sessions on a running review they belong to; a new verdict from the same reviewer replaces its earlier one, and the recorded verdict is returned.

## `src/index.ts`

- `DeliveryView` exposes the next responsible actor and actionable review and landing preconditions. Attempt times are Unix milliseconds. Unknown commit IDs and unavailable times are null. A review ID on a landing identifies the pass used when that landing was queued.
- `delivery.handoff.offer` and `delivery.handoff.recall` require direct user authorization with the current delivery or handoff revision. `delivery.handoff.candidates` returns eligible local sessions on the actual source branch. The project brief exposes the latest handoff's public state and reply time.
- `delivery.watch.arm` binds one existing accepted handoff and the displayed signed contract and branch tips. `delivery.watch.cancel` uses the watch revision. Delivery projections return the observed commits and the resulting dispatch state. Other principals can use their existing scoped delivery brief.
- `delivery.attention.read` accepts the current source revision and exact project, delivery and attention IDs from `needs_you.list`. It records the user's read receipt without altering delivery or authorization history.
- A delivery may start with a draft of 1–20 criteria, each up to 500 characters. Contract updates and acceptance require the current delivery revision in the command envelope. Acceptance also names the displayed contract version. Versioned review and land requests confirm that version with `expected_contract_version`. Missing stamps on historical attempts identify version zero. The history projection returns all versions, newest first.

- `ProjectPlanView.plan.milestones[].state` is one of locked, open, checking, check_failed, waiting_you and done; checking and check_failed come from milestone checks. `project.plan.milestone.require` and `project.plan.milestone.accept` are user only and take the plan revision; accept is refused with invalid_state unless the milestone is waiting_you. `conductor.spawn.plan_item` names the plan item the new session works on.
- `conductor.plan_set.milestones[].checks` takes at most 8 commands in the shape of `project.gate.set` commands. The stored milestone keeps the newest run as `check_run`: its id, the commit it checked, ISO start and finish times, the results in the shape of `session.gate_checked` results, the name of the failed command as `failed`, and `error` when the run could not finish, daemon_restart after a restart. The view adds `check` with passed and total counts and the failed command name, and the stored `check_run`. `project.plan.milestone.recheck` is user only, takes the plan revision and is refused with invalid_state unless the milestone is check_failed.

- `ChangeRow.review.rejection` is optional. When present, its review ID, runtime, verdict summary and time identify the rejection still blocking automatic landing. The surrounding review ID continues to identify the newest round.
- `review.range.expected_range` accepts an optional pair of commits for clients confirming a preview. Older clients can continue sending refs alone. `project.range_reviews` returns a bounded project history with review IDs, refs, target commits, reviewers and known start times.
- `conductor.answer.source` is optional in the schema because a main agent answers without it. Control requires it for a bot: a `decision` source names a current decision of the user in project memory, and a `user_message` source gives the session id and a quote of at most 2000 characters. The schema does not check the 12-character minimum or that the user wrote the quote; `requireAnswerSource` does.
- `botTools` names the tools that only a bot session gets, and `BOT_TEMPLATES.blank` is the capability set that every bot keeps (`read`, `channel`). Which of the tools a bot sees depends on its capabilities, through `CAPABILITY_ACTIONS` in control. `assign` is in `BOT_CAPABILITIES` and `BOT_TEMPLATES.coordinator`, and no command checks it.
- `bot.update` clears `function`, `instructions`, `wake` and `model` with `null`; an absent field stays as it is. `bot.create` and `bot.update` take `wake` (`max_turns_per_day` 1 to 12, `min_interval_seconds` 5 to 3600, quiet hours as minutes of the UTC day), and the app does not offer it.
- `channel.read` and `project.channel` return the latest 200 messages, oldest first. `after` is a time in Unix milliseconds and matches a message by its `updated_at` when it has one, so an updated progress card comes back.
- `ChannelMessage.hop` counts the bot messages in a chain of replies, `truncated` marks a message stored but delivered to nobody for passing hop 3, and `skipped` lists the bots a message named or defaulted to but did not reach or wake, each with `wake_limit`, `budget` or `not_accepting`; a skipped bot is not in `delivered_to`.
