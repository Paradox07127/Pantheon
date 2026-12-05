# 0009 apps/desktop: decisions moved out of comments

Status: accepted, 2026-11-30

These decisions were comments in `apps/desktop` until ADR 0001 removed comments from production code. Each section is a source file under `apps/desktop/`; each entry starts with the symbol it constrains.

## `electron.vite.config.ts`

- `app-icons plugin`: The app-icons build plugin copies src/main/app-icons into out/main/app-icons because the main process reads its icons from that folder at run time rather than importing them.
- `main.build.externalizeDeps`: @pantheon/protocol is bundled into the main process instead of left external, because a packaged app has no node_modules beside its main bundle to load it from.
- `preload build`: The preload script is built as CommonJS because Electron's sandboxed preload scripts cannot run as ES modules.
- `renderer.build.minify`: minify: true is set explicitly for the renderer because electron-vite turns renderer minification off unless it is configured.
- `renderer keepNames`: The renderer build keeps function and class names (keepNames) so React component names stay readable in a packaged build's stack traces and debug reports.

## `scripts/dev.mjs`

- `(script)`: The desktop dev script runs electron-vite dev --watch; on macOS it runs a renamed copy of Electron.app (Pantheon Dev.app) because the menu bar and Dock take the app's name from the bundle's Info.plist, not from code.
- `(script)`: On macOS the app name in the menu bar and Dock comes from the bundle (CFBundleName), so setting the name in code is not enough in development; a renamed bundle copy is required.
- `(plist edits)`: The dev bundle sets CFBundleVersion to the app version too, because the macOS About panel shows CFBundleVersion in brackets after the short version and would otherwise show Electron's version.
- `(icon copy)`: The dev bundle's Contents/Resources/electron.icns is overwritten with the Pantheon icon because the About panel and Finder draw the bundle's icon file, not the runtime-set icon.
- `(codesign)`: After editing Info.plist the dev bundle must be re-signed ad hoc (codesign --force --deep --sign -), because the edit breaks Electron's ad-hoc signature and macOS refuses to launch it.
- `(utimes, lsregister)`: The dev bundle's modification date is set to now and it is re-registered with lsregister, because macOS caches bundle icons by path and date and ditto preserves Electron.app's original date, so the old icon would persist.

## `src/main/badge.ts`

- `FIGURES`: Each FIGURES glyph is five rows, top row first, of a 3-bit number whose bit 2 is the leftmost dot of a three-dot-wide figure.
- `countBitmap`: countBitmap returns a 32x32 pixel bitmap in premultiplied BGRA byte order (the format the taskbar overlay icon expects): a red disc with the count in white, shown as 99+ above 99.

## `src/main/browser-view.ts`

- `CAPTURE_BASE64_MAX`: Browser screenshots are shrunk until their base64 is at most CAPTURE_BASE64_MAX (700,000 characters), leaving headroom under the daemon's 1 MiB request body limit for commands.
- `handleBrowser`: The in-app browser session installs permission request and check handlers that deny everything, because Electron grants any permission a session has no handler for.
- `handleBrowser`: The in-app browser filters will-navigate, will-redirect and will-frame-navigate through browserUrl in addition to validating IPC input, because page navigation and redirects reach the network without passing through renderer IPC.
- `handleBrowser`: Browser view bounds from the renderer are in CSS pixels and are multiplied by the host window's zoom factor before setBounds, which expects window pixels.

## `src/main/browsers.ts`

- `scanBrowsers`: scanBrowsers treats a browser bundle that cannot be stat'ed (EACCES, ELOOP) as not installed in that root and continues with the next root, rather than failing the scan.

## `src/main/cli-install.ts`

- `CLI_MARKER`: The installed ~/.local/bin/pantheon launcher has CLI_MARKER as its second line; installCli overwrites an existing pantheon file only if it carries this marker, otherwise the file is someone else's and is reported as occupied.
- `cliInstallOffered`: The menu does not offer installing the CLI launcher on Windows or when running as an AppImage, because an AppImage's resources move on every launch and the launcher's paths would break.

## `src/main/daemon.ts`

- `BridgeOptions.packaged`: A packaged desktop app spawns a daemon only when it has a bundled launch (or runs in WSL); a packaged app without a launch never starts one and reports no daemon running.
- `BridgeOptions.wsl`: With the wsl option the bridge runs the daemon inside the named WSL distro, unpacked from a runtime archive; runtimeArchive and desktopDataDir are Windows paths and are converted with wslpath inside the distro.
- `BridgeOptions.unavailable`: When BridgeOptions.unavailable is set it is the reason no daemon can run on this machine, and every bridge request fails with that text as a daemon_unavailable error.
- `BridgeOptions.recheck`: BridgeOptions.recheck is called before each connection attempt only while an unavailable reason is set; the unavailable and wsl values it returns replace the bridge's current ones, so a fixed environment (e.g. WSL installed later) recovers without restarting the app.
- `BridgeOptions.version`: BridgeOptions.version is the packaged app's version; when set, a running daemon of a different version that this bridge owns (and did not just start) is replaced once no session is active. When unset (development) no version check happens.
- `WslRuntime`: WslRuntime.root and WslRuntime.data are Linux paths inside the WSL distro (the unpacked runtime folder and the daemon's data folder), not Windows paths.
- `INSTALL_RUNTIME_SCRIPT`: INSTALL_RUNTIME_SCRIPT takes the Windows path of the runtime archive as $1 and the runtime version as $2, and installs only if that version's folder lacks daemon/dist/main.js. It unpacks into a staging folder and moves it in so a half-unpacked runtime never counts as installed; its last two output lines are the runtime folder and the data folder, which the caller parses.
- `parseManifestOutput`: parseManifestOutput searches for the last start and separator marker lines because bash -l may print login-profile output before the manifest; anything before the markers must be ignored.
- `WSL_LAUNCH_SCRIPT`: WSL_LAUNCH_SCRIPT is run with bash -lc, so its positional arguments start at $0: $0 is the node binary, $1 the daemon entry, $2 the data folder, $3 the Windows desktop data folder, $4 the CLI entry, and $5 onward extra daemon flags. startInWsl must pass them in that order.
- `attachmentLimit`: attachmentLimit (20 MiB, in bytes) mirrors the daemon's upload limit for one attachment on /v1/attachments (apps/daemon/src/index.ts bodyLimit maxSize); the two values must stay equal so the desktop rejects oversize files before uploading.
- `ownsDaemon`: ownsDaemon matches the ps command line exactly against the lines start produces (with or without --allow-fixture), because ps joins arguments with spaces and any looser match could be ambiguous with paths containing spaces.
- `wslOwns`: wslOwns accepts a daemon of the same data folder started from any runtime version folder beside the current one, so a daemon left running from an older installed runtime is still recognised as owned and can be replaced.
- `DaemonBridge.command`: session.merge commands get a 250 s timeout instead of 5 s because a merge may first add and commit the session's files, which runs the user's git hooks.
- `DaemonBridge.query`: extensions.inventory and runtime.models queries get a 15 s timeout because they include the runtime's discovery and the daemon's own deadline.
- `DaemonBridge.query`: runtime.status gets a 45 s timeout because it waits for the runtime preflight's version probe and account check.
- `DaemonBridge.query`: device.probe and device.list with refresh get a 25 s timeout because they wait for ssh and a login shell; mcp.status gets 65 s because it waits for the adapters' MCP server start.
- `DaemonBridge.attach`: The cast of attachment bytes to Uint8Array<ArrayBuffer> is safe because bytes come from readFile or a structured clone over IPC, which never produce a SharedArrayBuffer.
- `DaemonBridge.terminalSubscribe`: On the terminal WebSocket, terminal output arrives as binary frames and the only text frame is the final JSON exit message carrying the exit code.
- `DaemonBridge.openWorkspace`: openWorkspace takes a workspace id, not a path, and looks the path up from the daemon's board because the renderer is not trusted to supply filesystem paths.
- `DaemonBridge.openWorkspace`: The local parameter of openWorkspace maps the daemon's workspace path to a path this desktop process can stat (for example a WSL path to a Windows path); the launcher still receives the daemon's original path.
- `DaemonBridge.roots`: DaemonBridge.roots returns every project root and workspace path; it is the security allow-list, and the renderer may open files only inside these directories.
- `DaemonBridge.watchBuilds`: watchBuilds compares the newest compiled .js mtime with the daemon manifest's started_at at startup, because a build written while no app was watching produces no change event and the daemon would otherwise keep running stale code.
- `DaemonBridge.ownedDaemon`: A pid read from the daemon manifest must be a positive integer before it is used, because signalling pid 0 or a negative pid addresses whole process groups.
- `DaemonBridge.restart`: A daemon running in WSL has a Linux pid, so restart must signal it with kill inside the distro rather than process.kill from Windows.
- `DaemonBridge.restart`: After the old daemon exits, restart awaits any in-flight connect before clearing the connection, because a request that failed meanwhile may already be starting the replacement daemon.
- `DaemonBridge.request`: A request timeout is reported as command_timeout or query_timeout and keeps the cached connection, because a slow answer means a busy daemon, not a lost one, and the daemon still runs a received command to the end.
- `DaemonBridge.find`: When the daemon's process is alive but slow to answer, find waits up to 20 s instead of starting another daemon, because the live daemon holds the data directory and a second one would only exit.
- `DaemonBridge.find`: For WSL, startedPid is set from the manifest pid after the daemon becomes live, because the spawned wsl.exe has a Windows pid while the daemon is identified by its pid inside the distro.
- `DaemonBridge.find`: On a protocol version mismatch the daemon is deliberately not cached as the connection, so the next request checks again and picks up a replaced daemon.
- `DaemonBridge.find`: When the running daemon's version differs from the app's, the bridge keeps serving from it and starts reloadDaemon in the background, which waits until no session is active before replacing it, like a development reload.
- `DaemonBridge.probe`: probe's busy flag means the daemon's process is alive but did not answer within the timeout; it is only determined outside WSL, so in WSL busy is always false.
- `DaemonBridge.probe`: probe checks that the manifest pid is a positive integer before calling alive(pid), because pid 0 or a negative pid addresses process groups.
- `DaemonBridge.start`: The bridge passes --allow-fixture to the daemon only when PANTHEON_ALLOW_FIXTURE=1, because the fixture runtime runs scripted turns without a sandbox and must be opt-in for test runs only.
- `DaemonBridge.startInWsl`: startInWsl keeps the daemon as the foreground process of a detached wsl.exe because a WSL distro shuts down soon after its last wsl.exe exits.
- `DaemonBridge.startInWsl`: startInWsl prefers %ProgramFiles%\WSL\wsl.exe over System32's wsl.exe: the System32 one is a stub that starts the WSL app's wsl.exe, and when spawned detached the stub has no console, so the real wsl.exe opens a visible console window (often Windows Terminal).
- `DaemonBridge.startInWsl`: Spawning System32's wsl.exe stub detached makes Windows show a console window, which is why the WSL app's own wsl.exe is used when present.
- `DaemonBridge.startInWsl`: The WSL daemon is started through bash -l (a login shell) so it inherits the user's PATH, where the claude and codex CLIs are installed.

## `src/main/editors.ts`

- `KNOWN_EDITORS`: KNOWN_EDITORS is in default-preference order (the first installed one is selected when the user saved none), and each id is the macOS .app bundle name without .app, which scanEditors looks up in the application folders.
- `Editor.path`: Editor.path is platform dependent: on macOS it is the full path of the .app bundle; on Windows and Linux it is the full path of the editor's command line tool.
- `whereLookup`: whereLookup keeps only where.exe matches ending in .exe, .cmd or .bat, because where.exe also lists files cmd.exe cannot run, such as VS Code's extensionless shell script.
- `COMMAND_EDITORS`: COMMAND_EDITORS lists editors found by CLI on Windows and Linux in the same order as KNOWN_EDITORS; its windows flag marks the editors that can open WSL folders, and only those are offered on Windows.

## `src/main/index.ts`

- `--pantheon-offscreen-acceptance` requires fixture mode and a dedicated data directory. Every test window renders offscreen with renderer throttling disabled for CDP input and screenshots. On macOS the app runs as an accessory. Test runs suppress window activation, system notifications, native UI and external app launches. A fixture-only preload method lets CDP verify Electron's visibility, focus and offscreen state before sending input or taking screenshots.

- `--no-protocol-registration` allows a packaged preview to open with its own data directory while leaving the installed app’s deep-link registration in place. The regular packaged launch continues to register the handler.

- `remote-debugging-port`: An unpackaged desktop app sets remote-debugging-port to 0 so Chromium picks a free port and writes it to DevToolsActivePort in userData; the switch must be appended before the app is ready or it has no effect.
- `remote-debugging-port`: When remote-debugging-port is already given on the command line, as the acceptance test runs do, the desktop app keeps that port instead of forcing 0.
- `userData`: The desktop app moves Electron's userData to resolveDesktopUserDataDirectory, because Electron's default (~/Library/Application Support/Pantheon on macOS) is the daemon's data directory and the two must not share it.
- `primary`: Only a packaged app takes Electron's single-instance lock: the lock is keyed on userData, which development apps share, so a dev app always runs as primary.
- `open-url/open-file handlers`: The open-url and open-file handlers are registered before the app is ready, because the link or folder that launches the app is delivered before ready; their actions are queued with afterStart until the main window exists.
- `resources`: A packaged app started from Finder does not inherit the user's login-shell PATH, so the packaged daemon launch captures it with shellPath; resources (process.resourcesPath) is only set under Electron and only used for a packaged primary instance.
- `windowsResources`: On Windows the desktop app runs the daemon inside a WSL distro; when no distro is found the bridge still starts and the daemon reports itself unavailable with instructions instead of failing.
- `wslSetup`: If the WSL prerequisite check itself cannot run, wslSetup reports no missing pieces and lets the daemon start, so the daemon start reports the real error rather than a guessed one.
- `wslSetup runtimeVersion`: The WSL runtimeVersion is the app version plus the linux-runtime.tar.gz mtime in ms, so a new build with the same version number still unpacks the runtime again in the distro.
- `DaemonBridge recheck`: On Windows the bridge's recheck looks up the WSL distro again on each connection, so a distro installed or repaired after the app started is picked up without restarting the app.
- `desktop`: desktop picks whose editors, terminals and paths the app uses: linux on Linux, win32 on Windows with a WSL distro, and darwin otherwise, including a Windows app with no distro, which keeps the macOS lookups.
- `windows`: The windows map holds every open Pantheon window with its context, and there is at most one window of kind 'main'; mainWindow relies on that.
- `crashPages`: crashPages holds, per window, the crash that made it reload into the crash-page-only mode; the entry is consumed when the reloaded page reads it once through pantheon:crashPage.
- `quitFallback`: When the main page does not answer a quit request within 2 s (for example while it draws its crash screen), quitFallback quits anyway, so a broken page cannot block quitting.
- `quitQuestion`: Only one quit confirmation dialog is shown at a time; quit requests made while it is open wait for and share its answer.
- `subscriptions`: subscriptions is keyed by the page's own subscription ids, which are only unique within one page load; frames that arrive for an id that has been removed are dropped.
- `voiceRun`: voiceRun is a generation counter bumped by every start and cancel, so a voice start that awaited the microphone permission prompt can tell it was overtaken and must not start the engine.
- `sendLoaded`: sendLoaded defers a message to a window until did-finish-load when the page is still loading, because a loading page has no listener yet and the message would be lost.
- `launcher`: launcher's application argument is passed to macOS open -a and may be either an app name or the full path of a .app bundle.
- `detach`: detach sets windowsHide only when the command is cmd.exe, to hide the wrapper's console; hiding other launches would also hide the window that wt.exe opens.
- `pantheon:crashPage`: The crash-page flag is consumed when the preload reads it during page load, so only the reload right after a crash shows the crash page and any later reload draws the whole app again.
- `pantheon:browseDirectory`: When the daemon runs in a WSL distro, every path exchanged with the renderer is the distro's Linux path; the main process reads it through the distro's Windows share (windowsPathFromWsl).
- `listedWindows`: pantheon:snapshotWindow only captures windows that the picker listed in its last pantheon:listWindowSnapshots call, so a page cannot capture an arbitrary window id it was never shown.
- `pantheon:listWindowSnapshots`: Without screen recording permission macOS returns no windows of other apps, or only empty ones, so an empty list on macOS with screen access not granted is reported as permission denied.
- `pantheon:snapshotWindow`: desktopCapturer shrinks a thumbnail to fit the requested size, so snapshotWindow requests the largest display's physical pixel size to capture the window at full resolution.
- `pantheon:openInTerminal`: terminalCommand returns null only on Linux, when no known terminal is on PATH, and throws only on Windows, when cmdQuoted rejects a path; openInTerminal handles the first as terminal_unavailable and leaves the second to detach.
- `revealable`: Every project reports the same managed worktree folder in workspace.stale, so revealable queries only the first project to learn it.
- `showTarget`: A window still in firstContent has not drawn yet and shows itself once it does; showTarget and openWindow must not call show on it early.
- `notifications`: Each shown Notification is kept in the notifications set until it is clicked or closed, because a garbage-collected Notification loses its click handler.
- `pantheon:badge`: Every window's page reports the same project-wide waiting count, so pantheon:badge only applies the main window's report and ignores the others.
- `windowBackground`: windowBackground uses the page's reported background only when it was reported for the current light/dark scheme; after the system flips scheme those colours are stale and the fixed WINDOW_BACKGROUND stands in.
- `nativeTheme updated`: When the system theme flips, the main process repaints window backgrounds with the new scheme's fixed colour until the page follows the flip and reports its own colours.
- `pantheon:setThemeSource`: After a theme source change every window's background colour is updated, because a reload of an open window paints that background before the page draws.
- `firstContent`: firstContent maps a hidden window to what it does once its page reports its first drawn content; a window has no entry once it has drawn, so presence means not yet drawn.
- `pantheon:terminalSubscribe`: Terminal streams are stored in the same per-page subscriptions map with the page's ids, so a reload or navigation ends them together with event subscriptions.
- `createWindow`: Only the main window is shown before its page has drawn, with the theme background colour standing in; other windows stay hidden until first content (or a timeout).
- `createWindow`: Window icons are set only on Windows and Linux; macOS shows the app icon only in the Dock.
- `createWindow session-end`: quitting is set on the window's session-end event, not query-session-end, because a system shutdown cancelled by another app raises query-session-end without session-end.
- `render-process-gone`: A renderer crash during a quit is not recovered, because reloading the window would keep it open and cancel the quit.
- `will-frame-navigate`: Subframe navigations are allowed only to about:, the window's own visual and MCP App pages, and URLs an MCP App page's frameDomains allow; visual frames must stay on local pages and never reach the network.
- `did-start-navigation`: Subscription ids restart with each page load, so a main-frame navigation ends all of the old page's subscriptions (and cancels its voice recognition) before the new page can reuse ids.
- `did-start-navigation`: A main-frame navigation closes the window's embedded browser view, because the new page has no knowledge of the old page's view and could not control it.
- `context-menu`: The native edit/copy context menu only appears where the page lets the contextmenu event through; a page that cancels the event, as its own custom menus do, raises no context-menu event in the main process.
- `createWindow`: A secondary window that was saved maximized is maximized only in its first-content callback, because maximize() would show the window before its page has drawn.
- `createWindow`: A secondary window is shown at most 250 ms after the request even if its page has not drawn, because a later appearance reads as a missed click; the page background fills it meanwhile. A popover waits up to 5 s, and the timeout also covers a page that failed and never reports.
- `createWindow close`: With keep_running_on_close the main window is hidden instead of closed, so its page keeps running in the background, sending notifications and updating the badge.
- `createWindow close`: When the main window is hidden during voice input, the recognition is cancelled and the page gets an empty final event, because the hidden page keeps its composer and an empty final takes it out of voice input mode.
- `createWindow close`: A full-screen main window leaves full screen before it is hidden, because hiding a full-screen window leaves a black screen behind.
- `createWindow closed`: When the mini window is closed by something other than its switch (for example Close Window), the mini_window setting is turned off so it stays closed on the next start.
- `createWindow closed`: The main window is only actually closed outside a quit when keep_running_on_close is off (otherwise close hides it), so its closing quits the app.
- `openWindow`: openWindow does not show a window that is still waiting for its first content; that window shows itself when its page has drawn.
- `sendMenuAction`: A session window has no settings, sidebar or projects screen, so New Session, Open Project and Settings from a session window are sent to the main window (New Session in the session's project).
- `newWindow`: From the main window, New Window is delegated to the main page with pantheon:new-window, because only that page knows which project it is showing.
- `pantheon:askQuit`: The quit confirmation reveals the main window first, because it may be hidden while the app keeps running and macOS attaches the dialog to it as a sheet.
- `stopDaemonOnQuit`: A quit stops the daemon the app owns only when the user confirmed it (no session runs, or the user chose to stop them). A signal or the 2 s quitFallback keeps the daemon, because nobody chose to cut off running sessions. The stop happens in will-quit, after the windows close, so no page asks the bridge to start a daemon again.
- `pantheon:setPopoverHeight`: Sizes and coordinates from the page are CSS pixels, which the page zoom scales; the main process multiplies them by the zoom factor before sizing windows or placing menus.
- `applyTray`: The tray popover window is created hidden as soon as the tray icon is, so its page has drawn and measured its height by the first click.
- `applyTray`: On macOS the tray click steals app focus before showing the popover, because a menu bar click leaves another app active and the popover hides on blur only once Pantheon is the active app.
- `applyTray`: On Linux the tray menu must be set with setContextMenu because a Linux tray opens only a set menu; on macOS and Windows it is popped up on right-click, since a set menu would also open on left click and hide the popover.
- `iconImage`: Icon PNGs are read from app-icons/<kind>/ beside the main bundle, where the build copies them; iconImage depends on that build step.
- `trayImage`: Tray icon PNGs are drawn at twice their point size and loaded with scaleFactor 2.
- `applyAboutPanel`: The About panel's iconPath is drawn only on Windows and Linux; macOS ignores it and shows the bundle or Dock icon.
- `pantheon:addRecentProject`: Recent projects are added to the OS recent documents only on macOS and Windows, because Linux keeps no recent items for apps.
- `voiceEngine`: voiceEngine uses the user's chosen engine, else the bundled engine only on macOS 26 or later, where the system provides the speech model it needs; otherwise voice input has no engine.
- `pantheon:voiceStart`: voicePage is claimed before awaiting the microphone permission prompt, so a cancel, navigation or window close during the prompt ends the pending start.
- `pantheon:locale`: The preload reads the language synchronously once, before the page runs; a language change therefore reloads every window (pantheon:setLocale).
- `menuAccelerators`: menuAccelerators starts empty and is filled by the renderer, which sends the user's menu shortcut keys each time it loads; until then the menu uses DEFAULT_ACCELERATORS.
- `pantheon:popupAppMenu`: The x and y a page sends for popupAppMenu are CSS pixels scaled by the page zoom, so they are multiplied by the zoom factor before popping up the menu.
- `pantheon:popupMenu`: popupMenu resolves null on menu-will-close only after a setTimeout, because the click of the picked item can arrive after the menu closes and must win.
- `signal handlers`: SIGTERM, SIGINT and SIGHUP quit without asking the page, because a signal (kill, a pnpm relaunch, a test run) has no user to answer the quit confirmation.
- `signal handlers`: The signal handlers are registered after the app is ready, because Electron installs its own handlers during startup and would replace ones registered earlier.
- `setPermissionRequestHandler`: All windows and their frames (including visual and MCP App pages) share the default session, so its permission handlers grant only clipboard-sanitized-write, the one permission Pantheon's own page needs, and deny everything else.
- `setAsDefaultProtocolClient`: Only a packaged app registers itself as the pantheon:// handler, because a dev build would register the bare Electron binary.
- `applyAboutPanel`: applyAboutPanel runs at startup on every platform because Linux shows no About panel until its values are set.
- `setAppUserModelId`: On Windows the app sets AppUserModelId to dev.pantheon.desktop, the appId in electron-builder.yml, because Windows shows a dev build's notifications only with an app id; the two values must stay equal.
- `applyAppIcon`: A packaged app using the default pantheon-travertine icon does not override its icon, so macOS keeps drawing the bundle's own icon in the system style; any other choice, or a dev build, applies the chosen PNG.
- `activate`: IPC handlers are registered once at module load, so windows recreated later (for example on macOS activate) reuse them and must not register them again.
- `sendSystemAccent`: macOS raises no event when the accent colour changes, so on macOS the accent is re-sent to the pages whenever a window gains focus; other platforms use accent-color-changed.

## `src/main/ipc.ts`

- `createIpc`: Every pantheon: IPC handler in the desktop main process must be registered through createIpc's handle or handleFrom, which reject any call that does not come from the main frame of an open Pantheon window; registering with ipcMain.handle directly bypasses this sender check.

## `src/main/locales.ts`

- `matchLocale`: The desktop main process cannot import apps/web/src/i18n, so locales.ts duplicates its locale-matching rules (resolveLocale, matchLocale); a change to the web rules must be copied here so menus and the page pick the same language.
- `MenuText.enterFullScreen`: MenuText has both enterFullScreen and fullScreen because on macOS the system replaces the togglefullscreen item's label with Exit Full Screen while the window is full screen, so the macOS menu uses the 'Enter Full Screen' wording and other platforms use a plain toggle label.

## `src/main/mcp-app.ts`

- `APP_SOURCE`: APP_SOURCE accepts only https or wss sources made of printable ASCII without ; , quotes or backticks, because the domains come from an untrusted MCP App and are pasted into a Content-Security-Policy header, where such characters could end the directive or inject another source.
- `appCsp`: When an MCP App page declares no csp, appCsp returns the default policy defined by the MCP Apps spec (no network, inline scripts and styles only); it must stay aligned with the spec rather than be loosened.

## `src/main/open-target.ts`

- `resolveWslFile`: resolveWslFile refuses any path or root containing a backslash, because the Windows share path (\\wsl$) treats a backslash in a Linux file name as a directory separator and would resolve to a different file.
- `resolveWslFile`: resolveWslFile checks the result against the roots a second time in Linux path form, because Windows compares the share paths case-insensitively while WSL folders that differ only in case are distinct; the Windows-side check in resolveFile alone could accept a file outside the roots.
- `editorLaunch`: editorLaunch runs xed with DEVELOPER_DIR set to the chosen Xcode bundle, because bare xed follows xcode-select, which may point at the Command Line Tools, which do not include xed.
- `Launch.verbatim`: Launch.verbatim only matters on Windows: it maps to spawn's windowsVerbatimArguments, so the args reach the process without Node adding quotes (needed for hand-quoted cmd.exe command lines).
- `cmdQuoted`: cmdQuoted throws on words containing a double quote, %, CR, LF or NUL, because inside a cmd.exe double-quoted word a quote ends the quoting and %VAR% still expands; such words cannot be passed safely and must be rejected rather than escaped.
- `editorCommand`: On Windows editorCommand wraps the whole quoted command line in one more pair of quotes and runs cmd.exe /s /c, because /s strips exactly the outer quotes and keeps the inner ones regardless of the spaces the paths contain.

## `src/main/shell-env.ts`

- `parseShellPath`: The login-shell PATH is printed between two random markers and parsed from between them, because the user's rc files may print arbitrary text before and after the command's output.
- `captureShellPath`: For csh and tcsh captureShellPath passes only -l and writes the command on stdin, because those shells accept -l only as their sole flag.
- `captureShellPath`: captureShellPath spawns the shell detached in its own process group and kills the whole group on timeout, because processes started by the user's rc files share that group and would otherwise survive.
- `captureShellPath`: captureShellPath ignores the shell's exit status and parses whatever was printed, because an rc file that exits non-zero after the PATH was printed still leaves a usable PATH.
- `shellPath`: shellPath answers the daemon's PATH from the cache file immediately when one exists and refreshes the cache in the background for the next start; only without a cache does it wait for the login shell, and it falls back to the app's own PATH when the capture fails.

## `src/main/socket-tos.ts`

- `ignoreTypeOfServiceEinval`: On macOS the app wraps net.Socket.prototype.setTypeOfService to swallow EINVAL, because undici 7 in Node 24 throws it uncaught when the peer has reset the socket; remove the wrapper once the upstream fix nodejs/undici#5547 ships in the bundled Node.

## `src/main/terminals.ts`

- `scanTerminals`: scanTerminals treats a terminal bundle it cannot stat (EACCES, ELOOP) as not installed in that root and keeps looking in the next root, rather than failing the scan.
- `LINUX_TERMINALS`: The order of LINUX_TERMINALS is the default preference on Linux: when the user has chosen no terminal, the first one found on PATH in this order is used.
- `LINUX_TERMINALS`: x-terminal-emulator has no working-directory option, so it is started with bash -c 'cd "$1" && exec bash' to change into the folder.
- `windowsLaunch`: Every semicolon in the wsl.exe arguments passed to wt.exe is escaped with a backslash, because wt.exe splits its command line into separate commands at any unescaped semicolon, even inside one argument.
- `windowsLaunch`: In the cmd.exe fallback, `start` and its empty title must stay outside cmdQuoted, because cmd.exe does not recognise a quoted built-in command; only the wsl.exe words are quoted.
- `LOGINS`: The renderer only names the runtime (claude or codex); the login subcommand comes from the main-process LOGINS table, so a page cannot choose what command runs in the terminal.
- `runtimeLogin`: The macOS login script runs the runtime by bare name (claude or codex) because the runtime status reports no binary path; it relies on the terminal's login shell PATH to find it.

## `src/main/visual.ts`

- `HTTPS_ORIGIN`: Visual page hosts must be bare https origins (lowercase host, optional port, no path) because they are pasted into the page's Content-Security-Policy header; anything else could alter the policy.
- `VisualPages.serve`: VisualPages.serve does not validate hosts; every caller must first check them with visualHosts, since they go unescaped into the CSP header.
- `VisualPages.respond`: The visual page CSP names only this page's own /libraries/charts.js URL in script-src and never 'self' or the pantheon-visual: scheme, so no other visual page can supply script to it.

## `src/main/voice.ts`

- `VoiceRecognizer.stop`: In the voice engine contract, a 'stop' line written to the engine's stdin tells it to end the recording and emit its final text; the engine is not killed for a normal stop.
- `VoiceRecognizer.end`: Outside Windows the voice engine is spawned detached and ended by killing its whole process group, because the engine may be a wrapper script whose children share that group and would otherwise keep recording.
- `VoiceRecognizer.launch`: Errors on the engine's stdin are ignored because a stop written after the engine has already exited fails the write; the close handler already reports the outcome.
- `VoiceRecognizer.launch`: The child process 'error' event is ignored because a failed spawn also emits 'close', where the recognizer reports a 'failed' error to the listener when no final or error event arrived.

## `src/main/window.ts`

- `WindowState`: In the saved WindowState, x and y are absent until the window has been moved for the first time; absent x/y means the window has never been placed and is centred on the primary display.
- `WINDOW_BACKGROUND`: WINDOW_BACKGROUND copies the --bg colour of the light and dark themes in apps/web/src/index.css; when the web theme colour changes this constant must change too, or the window flashes a different colour before the page paints.
- `placeWindow`: placeWindow keeps saved bounds only when the window's top 44 px band, the strip the user drags the window by, lies inside a work area, so a restored window can always be grabbed and moved.
- `titleBarOverlay`: titleBarOverlay's colours copy the top bar's --sf and --tx from the light and dark themes of apps/web/src/index.css; they are placeholders used only until the page reports its own colours through setTitleBarTheme.
- `windowChrome`: The desktop app has no native title bar: the renderer's top bar acts as one. On macOS the traffic-light buttons are inset into it; on Windows and Linux the system draws the window buttons at its right end in the overlay colours, and the page's menu button replaces the native menu bar.
- `windowChrome`: On macOS trafficLightPosition y=20 vertically centres the window buttons in the web title bar, which is 52 px high (--titlebar in apps/web/src/index.css); changing either value requires changing the other.
- `DEFAULT_ACCELERATORS`: DEFAULT_ACCELERATORS duplicates the renderer's default shortcuts for rebindable menu items; the menu uses them only until the renderer sends the user's own bindings, so they must match the web defaults.
- `accelerator`: The renderer sends menu shortcuts in aria-keyshortcuts notation (e.g. Meta+Shift+K); accelerator converts them to Electron accelerators and rejects any shortcut without Meta, Control or Alt or with more than one key.
- `readWindowPlace`: In a WindowPlace, session_id '' means open the new-session composer in the project; an absent session_id means open the project itself.
- `accentHex`: The system accent colour arrives as an 8-digit RRGGBBAA hex string; accentHex drops the trailing alpha byte to get #rrggbb.
- `AppMenuOptions.installCli`: AppMenuOptions.installCli is left undefined in development builds, and an undefined installCli removes the Install CLI item from the menu.
- `AppMenuOptions.about`: AppMenuOptions.about is used by the non-macOS menu; the macOS menu opens the native About panel through the 'about' role instead of calling it.
- `appMenuTemplate`: On macOS appMenuTemplate builds the menu bar in the order Apple's Human Interface Guidelines prescribe; on Windows and Linux the same template is the popup menu shown by the title bar's menu button.

## `src/main/wsl.ts`

- `Prerequisites.missing`: Prerequisites.missing lists only what the daemon requires in the distro (git, bubblewrap, socat, user namespaces, libatomic); a missing Claude or Codex CLI is not listed, because each runtime is optional on its own.
- `RunWsl`: RunWsl's timeout is in milliseconds; past it the implementation must kill the process and reject, and input, when given, is written to the process's stdin.
- `listDistros`: listDistros offers only WSL 2 distros because WSL 1 cannot run bubblewrap, which the daemon's sandbox needs.
- `INTERACTIVE_PATH_SCRIPT`: INTERACTIVE_PATH_SCRIPT takes PATH from an interactive bash because .bashrc returns early in non-interactive shells before nvm and similar tools extend PATH. Markers skip what rc files print; stdin from /dev/null ends an rc file that reads input or execs another shell; setsid drops the terminal because an interactive bash with a terminal ignores SIGTERM, and timeout -k then kills it.
- `PREREQUISITE_SCRIPT`: PREREQUISITE_SCRIPT is fed to bash on stdin, so every command in it must take its stdin from /dev/null or it would consume the rest of the script; that is why each probe redirects </dev/null.
- `wslUnavailable`: When bubblewrap is missing the userns check fails too, so wslUnavailable only reports the user-namespace problem when bwrap is present; installing bubblewrap is the whole fix otherwise.
- `wslUnavailable`: The apt install command is placed at the end of the wslUnavailable message so the user can copy it as it is.
- `wslPathFromWindows`: wslPathFromWindows accepts either slash as a separator in drive paths and strips a leading \\?\ prefix, because that prefix only lifts the Windows path length limit and does not change the path.

## `src/preload/index.ts`

- `unclaimedClick`: A notification click that opened a new window reaches the preload before the page registers onNotificationClick, so the preload holds the last unclaimed click and hands it to the first listener; dropping the buffer loses clicks made while no window was open.
- `unclaimedPlace`: A place sent to a main window that was just opened arrives before the page registers onShowInMainWindow, so the preload keeps the last unclaimed place and hands it to the first listener.
- `voiceListener`: The preload keeps a single voiceListener: starting a recognition replaces the listener, so only the most recently started recognition in a page receives voice events.
- `crashPage`: crashPage is read with a synchronous IPC call at preload time because the page decides whether to show the crash page before its first render.
- `locale`: locale is read with a synchronous IPC call at preload time because the page must pick its language before its first render.
