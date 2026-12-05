import type {
  Event,
  Project,
  ProjectBrief,
  Session,
  SessionTurn,
  Workspace,
} from '@pantheon/domain';
import type { AttachmentMeta, BrowserPage, Command, LoginRuntime } from './index.js';

export type BridgeResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      error: {
        code: string;
        message: string;
        status?: number;
        details?: Record<string, unknown>;
        stack?: string;
      };
    };
export interface DaemonInfo {
  url: string;
  version: string;
  protocol_version: number;
  started_here: boolean;
  data_dir: string;
}
export interface AppInfo {
  version: string;
  electron: string;
  os: 'macos' | 'windows' | 'linux';
  os_version: string;
  arch: string;
}
export interface RendererCrash {
  reason: string;
  exit_code: number;
}
export interface BoardSnapshot {
  cursor: number;
  projects: Project[];
  project_briefs?: ProjectBrief[];
  sessions: Session[];
  session_turns: SessionTurn[];
  workspaces: Workspace[];
}
export interface BrowserRequest {
  request_id: string;
  session_id: string;
  action: 'open' | 'read' | 'screenshot';
  url?: string;
}
export type EventFrame =
  | { type: 'subscribed'; cursor: number }
  | { type: 'event'; event: Event }
  | { type: 'snapshot_required'; cursor: number }
  | { type: 'trace.changed'; revision: number }
  | { type: 'browser.request'; request: BrowserRequest }
  | { type: 'heartbeat'; cursor: number }
  | { type: 'closed'; code: number; reason: string };
export type TerminalFrame = { data: Uint8Array } | { exit: number } | { closed: true };
export interface FileRef {
  path: string;
  line?: number;
  column?: number;
  base?: string;
}
export type MenuAction =
  | 'new-session'
  | 'open-project'
  | 'settings'
  | 'about'
  | 'copy-diagnostics'
  | 'search'
  | 'toggle-sidebar'
  | 'toggle-details'
  | 'toggle-overview'
  | 'back'
  | 'forward'
  | 'shortcuts';
export interface NotificationTarget {
  project_id: string;
  session_id: string;
}
export interface WaitingSession extends NotificationTarget {
  title: string;
}
export type PopupMenuItem =
  | { separator: true }
  | {
      id: string;
      label: string;
      enabled: boolean;
      checked?: boolean;
      danger?: boolean;
      items?: PopupMenuItem[];
    };
export interface WindowContext {
  kind: 'main' | 'session' | 'project' | 'popover' | 'mini';
  project_id?: string;
  session_id?: string;
}
export type WindowRequest =
  | { kind: 'session'; project_id: string; session_id: string }
  | { kind: 'project'; project_id: string };
export interface WindowPlace {
  project_id: string;
  delivery_id?: string;
  session_id?: string;
}
type AppIconShape = 'pantheon' | 'monad' | 'sigma';
type AppIconColour = 'travertine' | 'black' | 'white' | 'dusk' | 'terracotta' | 'lapis';
export interface ShellPrefs {
  keep_running_on_close: boolean;
  show_tray_icon: boolean;
  tray_icon: AppIconShape;
  app_icon: `${AppIconShape}-${AppIconColour}`;
  voice_input: boolean;
  voice_engine: string | null;
  mini_window: boolean;
}
export type VoiceEvent =
  | { type: 'preparing'; progress?: number }
  | { type: 'ready' }
  | { type: 'level'; value: number }
  | { type: 'partial'; text: string }
  | { type: 'final'; text: string }
  | {
      type: 'error';
      code: 'microphone_denied' | 'speech_denied' | 'unavailable' | 'failed';
      message: string;
    };
export const ZOOM_FACTORS: readonly number[] = [0.9, 1, 1.1, 1.25];

export type UiLocale = 'en' | 'zh-CN';
export type UiLocaleChoice = 'system' | UiLocale;
export interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface BrowserState {
  id: string;
  url: string;
  title: string;
  can_go_back: boolean;
  can_go_forward: boolean;
  loading: boolean;
}
export interface WindowSnapshotSource {
  id: string;
  name: string;
  thumbnail: string;
}
export interface DesktopBridge {
  locale: { choice: UiLocaleChoice; resolved: UiLocale };
  setLocale(choice: UiLocaleChoice): Promise<unknown>;
  appInfo(): Promise<AppInfo>;
  logsDir(): Promise<string>;
  lastCrash(): Promise<RendererCrash | null>;
  crashPage: RendererCrash | null;
  exportDiagnostics(): Promise<BridgeResult<string | null>>;
  daemonStarting(): Promise<boolean>;
  pathForFile(file: File): string;
  daemon(): Promise<BridgeResult<DaemonInfo>>;
  command(command: Command): Promise<BridgeResult<unknown>>;
  query(method: string, params?: Record<string, string | string[]>): Promise<BridgeResult<unknown>>;
  subscribe(
    options: { cursor?: number; project_id?: string; browser?: boolean },
    listener: (frame: EventFrame) => void,
  ): () => void;
  terminalSubscribe(terminal_id: string, listener: (frame: TerminalFrame) => void): () => void;
  chooseDirectories(): Promise<BridgeResult<string[]>>;
  browseDirectory(path: string): Promise<
    BridgeResult<{
      path: string;
      parent: string | null;
      entries: { name: string; path: string; hidden: boolean }[];
    }>
  >;
  chooseFiles(project_id: string): Promise<BridgeResult<AttachmentMeta[]>>;
  attachFile(
    project_id: string,
    name: string,
    mime: string,
    bytes: Uint8Array,
  ): Promise<BridgeResult<AttachmentMeta>>;
  listWindowSnapshots(): Promise<
    BridgeResult<{ permission: 'granted' | 'denied'; windows: WindowSnapshotSource[] }>
  >;
  snapshotWindow(project_id: string, id: string): Promise<BridgeResult<AttachmentMeta>>;
  openInTerminal(workspace_id: string): Promise<BridgeResult<null>>;
  openInEditor(workspace_id: string): Promise<BridgeResult<null>>;
  editors(): Promise<
    BridgeResult<{ editors: { id: string; name: string }[]; selected: string | null }>
  >;
  chooseEditor(id: string): Promise<BridgeResult<null>>;
  terminals(): Promise<
    BridgeResult<{ terminals: { id: string; name: string }[]; selected: string | null }>
  >;
  chooseTerminal(id: string): Promise<BridgeResult<null>>;
  listBrowsers(): Promise<BridgeResult<{ id: string; name: string; path: string }[]>>;
  chooseBrowser(id: string | null): Promise<BridgeResult<null>>;
  chosenBrowser(): Promise<BridgeResult<string | null>>;
  browserOpen(input: { url: string; bounds: BrowserBounds }): Promise<BridgeResult<{ id: string }>>;
  browserNavigate(input: { id: string; url: string }): Promise<BridgeResult<null>>;
  browserBack(input: { id: string }): Promise<BridgeResult<null>>;
  browserForward(input: { id: string }): Promise<BridgeResult<null>>;
  browserReload(input: { id: string }): Promise<BridgeResult<null>>;
  browserSetBounds(input: { id: string; bounds: BrowserBounds }): Promise<BridgeResult<null>>;
  browserClose(input: { id: string }): Promise<BridgeResult<null>>;
  browserRead(input: { id: string }): Promise<BridgeResult<BrowserPage>>;
  browserCapture(input: { id: string }): Promise<BridgeResult<BrowserPage>>;
  onBrowserState(listener: (state: BrowserState) => void): () => void;
  visualServe(input: { html: string; hosts?: string[] }): Promise<BridgeResult<{ url: string }>>;
  appServe(input: {
    html: string;
    csp?: {
      connectDomains?: string[];
      resourceDomains?: string[];
      frameDomains?: string[];
      baseUriDomains?: string[];
    };
  }): Promise<BridgeResult<string>>;
  appRelease(url: string): Promise<BridgeResult<null>>;
  openLink(url: string): Promise<BridgeResult<null>>;
  openFile(ref: FileRef, editorId?: string): Promise<BridgeResult<null>>;
  fileMenu(ref: FileRef): Promise<BridgeResult<null>>;
  revealPath(path: string): Promise<BridgeResult<null>>;
  notify(input: {
    title: string;
    body: string;
    target?: NotificationTarget;
    silent?: boolean;
  }): Promise<void>;
  setBadge(count: number, waiting?: WaitingSession[]): Promise<void>;
  keepAwake(input: { enabled: boolean; running: number }): Promise<void>;
  zoomFactor(factor?: number): Promise<BridgeResult<number>>;
  setMenuShortcuts(keys: Partial<Record<MenuAction, string>>): Promise<BridgeResult<null>>;
  setTitleBarTheme(colours: {
    dark: boolean;
    color: string;
    symbolColor: string;
    background: string;
  }): Promise<BridgeResult<null>>;
  setThemeSource(source: 'system' | 'light' | 'dark'): void;
  ready(): void;
  popupAppMenu(x: number, y: number): Promise<BridgeResult<null>>;
  popupMenu(items: PopupMenuItem[]): Promise<string | null>;
  onMenuAction(listener: (action: MenuAction) => void): () => void;
  onNotificationClick(listener: (target: NotificationTarget) => void): () => void;
  runtimeLogin(runtime: LoginRuntime): Promise<BridgeResult<void>>;
  openWindow(request: WindowRequest): Promise<BridgeResult<null>>;
  windowContext(): WindowContext;
  showInMainWindow(place: WindowPlace): Promise<BridgeResult<null>>;
  onShowInMainWindow(listener: (place: WindowPlace) => void): () => void;
  onNewWindowRequest(listener: () => void): () => void;
  onQuitRequest(listener: () => void): () => void;
  confirmQuit(): Promise<void>;
  askQuit(question: {
    message: string;
    detail: string;
    stop: string;
    quit: string;
    cancel: string;
  }): Promise<void>;
  setPopoverHeight(px: number): Promise<void>;
  revealMain(action?: MenuAction): Promise<void>;
  appFocused(): Promise<boolean>;
  setAlwaysOnTop(on: boolean): Promise<BridgeResult<null>>;
  setMiniWindow(shown: boolean): Promise<BridgeResult<null>>;
  miniWindowShown(): Promise<BridgeResult<boolean>>;
  shellPrefs(): Promise<BridgeResult<ShellPrefs>>;
  setShellPrefs(patch: Partial<ShellPrefs>): Promise<BridgeResult<ShellPrefs>>;
  voiceAvailable(): Promise<boolean>;
  voiceStart(locale: UiLocale, listener: (event: VoiceEvent) => void): void;
  voiceStop(): void;
  voiceCancel(): void;
  voiceRetry(): void;
  openPrivacySettings(pane: 'microphone' | 'speech' | 'screen'): Promise<BridgeResult<null>>;
  chooseVoiceEngine(): Promise<BridgeResult<string | null>>;
  addRecentProject(root: string): Promise<BridgeResult<null>>;
  openAtLogin(): Promise<BridgeResult<boolean | null>>;
  setOpenAtLogin(on: boolean): Promise<BridgeResult<boolean>>;
  systemAccent(): Promise<string | null>;
  onSystemAccent(listener: (accent: string | null) => void): () => void;
}
