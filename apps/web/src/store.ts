import { create } from 'zustand';
import type { WorkbenchSession } from '@pantheon/protocol';
import { useBoard } from './data/board';
import { readStorage, writeStorage } from './data/local-storage';
import {
  currentProject,
  readCurrentProjectId,
  useCurrentProject,
  windowProjectId,
} from './data/current-project';
import { storeQuery } from './data/query-cache';
import { readQuery } from './data/workbench-sessions';
import type { PlanDraft, PlanPending } from './screens/project/plan-edit';
import type { PanelTab, SessionGroupKey } from './screens/sessions/model';
import { navPage, useSettingsView } from './screens/settings/view';
import { shownWindow } from './shell/window-kind';

export type Screen = 'sessions' | 'project' | 'changes' | 'flow' | 'trace' | 'memory' | 'projects';

export type TraceTab = 'timeline' | 'runs' | 'activity' | 'diagnose' | 'approved' | 'workflow';
export type MemoryTab = 'overview' | 'entries' | 'diagrams' | 'graph';

export type Theme = 'light' | 'dark' | 'system';

export type SplitPane = 'left' | 'right';

export type ProjectScreen = Exclude<Screen, 'projects'>;

interface ProjectPlace {
  screen: ProjectScreen;
  sessionId: string | null;
}

interface ShellLocation {
  projectId: string | null;
  screen: Screen;
  sessionId: string | null;
}

const THEME_KEY = 'pantheon.theme';
const PLACES_KEY = 'pantheon.projectPlaces';
export const DELIVERIES_OPEN_KEY = 'pantheon.deliveries.open.';
export const DELIVERY_SELECTION_KEY = 'pantheon.delivery.selection.';
const HISTORY_LIMIT = 50;
const PROJECT_SCREENS: readonly string[] = ['sessions', 'project', 'changes', 'trace', 'memory'];

export function readTheme(storage?: Pick<Storage, 'getItem'>): Theme {
  try {
    const value = (storage ?? localStorage).getItem(THEME_KEY);
    return value === 'light' || value === 'dark' ? value : 'system';
  } catch {
    return 'system';
  }
}

export function resolveTheme(theme: Theme, prefersDark: boolean): 'light' | 'dark' {
  if (theme !== 'system') return theme;
  return prefersDark ? 'dark' : 'light';
}

function startScreen(storedProjectId: string | null): Screen {
  return storedProjectId ? 'sessions' : 'projects';
}

function readPlaces(): Record<string, ProjectPlace> {
  try {
    const value: unknown = JSON.parse(readStorage(PLACES_KEY) ?? '{}');
    return value && typeof value === 'object' ? (value as Record<string, ProjectPlace>) : {};
  } catch {
    return {};
  }
}

function readPlace(projectId: string): ProjectPlace {
  const place = readPlaces()[projectId];
  const sessionId = typeof place?.sessionId === 'string' ? place.sessionId : null;
  return {
    screen: PROJECT_SCREENS.includes(place?.screen as string) ? place!.screen : 'sessions',
    sessionId,
  };
}

function writePlace(projectId: string, place: ProjectPlace) {
  writeStorage(PLACES_KEY, JSON.stringify({ ...readPlaces(), [projectId]: place }));
}

export interface ShellState {
  screen: Screen;
  theme: Theme;
  sessionId: string | null;
  followed: string | null;
  sessionRestored: boolean;
  sessionTab: PanelTab | null;
  sessionRun: string | null;
  sessionGroup: SessionGroupKey | null;
  sessionOpened: number;
  renaming: string | null;
  splitId: string | null;
  splitPane: SplitPane;
  openSplit: (sessionId: string) => void;
  closeSplit: (pane: SplitPane) => void;
  focusPane: (pane: SplitPane) => void;
  history: ShellLocation[];
  historyIndex: number;
  traceTab: TraceTab;
  memoryTab: MemoryTab;
  lastDiscard: Record<string, { undoId: string; title: string; toast: string; at: number }>;
  planDrafts: Record<string, PlanDraft>;
  planPending: Record<string, PlanPending>;
  planSending: Record<string, true>;
  planErrors: Record<string, string>;
  runsSession: string | null;
  runsView: 'now' | 'history';
  showRuns: (sessionId: string | null) => void;
  setTraceTab: (tab: TraceTab) => void;
  setMemoryTab: (tab: MemoryTab) => void;
  setScreen: (screen: Screen) => void;
  openSessions: () => void;
  openSession: (sessionId: string, tab?: PanelTab, runId?: string) => void;
  openSessionGroup: (group: SessionGroupKey) => void;
  startNewSession: () => void;
  followFirstSession: () => void;
  follow: (sessionId: string | null) => void;
  openSettings: (projectId: string | null) => void;
  deliveryJump: { projectId: string; id: string; key: string } | null;
  openProjectDelivery: (projectId: string, deliveryId: string) => void;
  openProject: (projectId: string) => void;
  openProjectSession: (projectId: string, sessionId: string) => void;
  openProjectSessions: (projectId: string) => void;
  openProjectMemory: (projectId: string, tab: MemoryTab) => void;
  openProjectApproved: (projectId: string) => void;
  back: () => void;
  forward: () => void;
  checkRestoredSession: (sessionIds: readonly string[]) => void;
  setTheme: (theme: Theme) => void;
  renameSession: (sessionId: string | null) => void;
}

type ShellPatch = Partial<ShellState> | ((state: ShellState) => Partial<ShellState>);

const sameLocation = (a: ShellLocation | undefined, b: ShellLocation) =>
  a?.projectId === b.projectId && a.screen === b.screen && a.sessionId === b.sessionId;

function shownProjectId(): string | null {
  const stored = useCurrentProject.getState().projectId;
  return currentProject(useBoard.getState().board, stored)?.id ?? stored;
}

function arrive(fromHistory: boolean) {
  const s = useShell.getState();
  const here: ShellLocation = {
    projectId: shownProjectId(),
    screen: s.screen,
    sessionId: s.sessionId,
  };
  if (here.screen !== 'projects' && here.projectId && !windowProjectId())
    writePlace(here.projectId, {
      screen: here.screen,
      sessionId: here.sessionId,
    });
  if (fromHistory || sameLocation(s.history[s.historyIndex], here)) return;
  if (shownWindow().kind === 'session' && (here.screen !== 'sessions' || !here.sessionId)) return;
  const history = [...s.history.slice(0, s.historyIndex + 1), here].slice(-HISTORY_LIMIT);
  useShell.setState({ history, historyIndex: history.length - 1 });
}

function navigate(patch: ShellPatch, projectId: string | null = null, fromHistory = false) {
  const fixed = windowProjectId();
  if (fixed && projectId && projectId !== fixed) {
    const { sessionId } = typeof patch === 'function' ? patch(useShell.getState()) : patch;
    void window.pantheon?.showInMainWindow({
      project_id: projectId,
      ...(typeof sessionId === 'string' ? { session_id: sessionId } : {}),
    });
    return;
  }
  if (projectId) useCurrentProject.getState().choose(projectId);
  useShell.setState(patch);
  const { sessionId, splitId } = useShell.getState();
  if (splitId && splitId === sessionId) useShell.setState(ONE_PANE);
  arrive(fromHistory);
}

const ONE_PANE = { splitId: null, splitPane: 'left' } as const;

function restore(location: ShellLocation): Partial<ShellState> {
  return {
    screen: location.screen,
    sessionId: location.sessionId,
    sessionRestored: true,
    sessionTab: null,
    sessionRun: null,
    sessionGroup: null,
  };
}

function step(by: number) {
  const { history, historyIndex } = useShell.getState();
  const to = historyIndex + by;
  const location = history[to];
  if (!location) return;
  navigate({ ...restore(location), historyIndex: to }, location.projectId, true);
}

async function startLocation(): Promise<ShellLocation> {
  const shown = shownWindow();
  if (shown.kind === 'session')
    return {
      projectId: shown.project_id,
      screen: 'sessions',
      sessionId: shown.session_id,
    };
  const projectId = windowProjectId() ?? readCurrentProjectId();
  const fresh = { projectId, screen: startScreen(projectId), sessionId: null };
  const kind = globalThis.window?.pantheon?.windowContext?.().kind ?? 'main';
  if (!projectId || kind !== 'main' || !readPlaces()[projectId]) return fresh;
  const place = readPlace(projectId);
  if (place.screen !== 'sessions' || !place.sessionId) return { projectId, ...place };
  const result = await readQuery('session.list', { project_id: projectId });
  const sessions =
    result.ok && Array.isArray(result.value) ? (result.value as WorkbenchSession[]) : null;
  if (sessions) storeQuery('session.list', projectId, sessions, Date.now());
  return sessions?.some((s) => s.id === place.sessionId && !s.archived_at)
    ? { projectId, ...place }
    : fresh;
}

const start = await startLocation();

export const useShell = create<ShellState>((set) => ({
  screen: start.screen,
  theme: readTheme(),
  sessionId: start.sessionId,
  followed: null,
  sessionRestored: start.screen !== 'sessions' && !!start.sessionId,
  sessionTab: null,
  sessionRun: null,
  sessionGroup: null,
  sessionOpened: 0,
  renaming: null,
  ...ONE_PANE,
  history: [start],
  historyIndex: 0,
  lastDiscard: {},
  planDrafts: {},
  planPending: {},
  planSending: {},
  planErrors: {},
  traceTab: 'timeline',
  memoryTab: 'overview',
  runsSession: null,
  runsView: 'now',
  showRuns: (runsSession) =>
    navigate({
      screen: 'trace',
      traceTab: 'runs',
      runsSession,
      sessionTab: null,
      sessionRun: null,
      sessionGroup: null,
    }),
  setTraceTab: (traceTab) => set({ traceTab }),
  setMemoryTab: (memoryTab) => set({ memoryTab }),
  setScreen: (screen) =>
    navigate({ screen, sessionTab: null, sessionRun: null, sessionGroup: null }),
  openSessions: () =>
    navigate({
      screen: 'sessions',
      sessionId: null,
      sessionRestored: false,
      sessionTab: null,
      sessionRun: null,
      sessionGroup: null,
    }),
  openSession: (sessionId, tab, runId) =>
    navigate((s) => ({
      screen: 'sessions',
      sessionId,
      sessionRestored: false,
      sessionTab: tab ?? null,
      sessionRun: runId ?? null,
      sessionGroup: null,
      sessionOpened: s.sessionOpened + 1,
    })),
  openSessionGroup: (sessionGroup) =>
    navigate({
      screen: 'sessions',
      sessionId: null,
      sessionRestored: false,
      sessionTab: null,
      sessionRun: null,
      sessionGroup,
    }),
  startNewSession: () =>
    navigate((s) => ({
      screen: 'sessions',
      sessionId: '',
      sessionRestored: false,
      sessionOpened: s.sessionOpened + 1,
    })),
  followFirstSession: () =>
    set((s) => ({ sessionId: s.splitId, sessionRestored: false, ...ONE_PANE })),
  follow: (followed) => set((s) => (s.followed === followed ? s : { followed })),
  openSettings: (projectId) =>
    useSettingsView.setState((v) => {
      const page = projectId && v.page === 'general' ? 'projects' : v.page;
      return {
        open: true,
        page,
        ...(projectId && navPage(page) === 'projects' && { detail: projectId }),
      };
    }),
  deliveryJump: null,
  openProjectDelivery: (projectId, deliveryId) => {
    const fixed = windowProjectId();
    if (fixed && fixed !== projectId) {
      void window.pantheon?.showInMainWindow({ project_id: projectId, delivery_id: deliveryId });
      return;
    }
    writeStorage(DELIVERIES_OPEN_KEY + projectId, '1');
    writeStorage(DELIVERY_SELECTION_KEY + projectId, deliveryId);
    navigate(
      () => ({
        ...restore({ projectId, screen: 'project', sessionId: null }),
        deliveryJump: { projectId, id: deliveryId, key: crypto.randomUUID() },
      }),
      projectId,
    );
  },
  openProject: (projectId) => navigate(restore({ projectId, ...readPlace(projectId) }), projectId),
  openProjectSession: (projectId, sessionId) =>
    navigate(
      (s) => ({
        screen: 'sessions',
        sessionId,
        sessionRestored: false,
        sessionTab: null,
        sessionRun: null,
        sessionGroup: null,
        sessionOpened: s.sessionOpened + 1,
      }),
      projectId,
    ),
  openProjectSessions: (projectId) =>
    navigate(
      {
        screen: 'sessions',
        sessionId: null,
        sessionRestored: false,
        sessionTab: null,
        sessionRun: null,
        sessionGroup: null,
      },
      projectId,
    ),
  openProjectMemory: (projectId, memoryTab) =>
    navigate(
      {
        screen: 'memory',
        memoryTab,
        sessionTab: null,
        sessionRun: null,
        sessionGroup: null,
      },
      projectId,
    ),
  openProjectApproved: (projectId) =>
    navigate(
      {
        screen: 'trace',
        traceTab: 'approved',
        sessionTab: null,
        sessionRun: null,
        sessionGroup: null,
      },
      projectId,
    ),
  back: () => step(-1),
  forward: () => step(1),
  checkRestoredSession: (sessionIds) =>
    set((s) =>
      s.sessionRestored
        ? {
            sessionRestored: false,
            sessionId: !s.sessionId || sessionIds.includes(s.sessionId) ? s.sessionId : null,
          }
        : {},
    ),
  setTheme: (theme) => {
    writeStorage(THEME_KEY, theme);
    set({ theme });
  },
  renameSession: (renaming) => set({ renaming }),
  openSplit: (splitId) =>
    navigate((s) => {
      const left = s.sessionId || s.followed;
      return left && left !== splitId
        ? {
            screen: 'sessions',
            sessionId: left,
            sessionRestored: false,
            splitId,
            splitPane: 'right',
          }
        : {};
    }),
  closeSplit: (pane) =>
    pane === 'right'
      ? set(ONE_PANE)
      : navigate((s) =>
          s.splitId ? { sessionId: s.splitId, sessionRestored: false, ...ONE_PANE } : {},
        ),
  focusPane: (splitPane) => set((s) => (s.splitPane === splitPane ? s : { splitPane })),
}));

useCurrentProject.subscribe((now, before) => {
  if (now.projectId !== before.projectId) useShell.setState({ ...ONE_PANE, runsSession: null });
});

if (typeof window !== 'undefined')
  window.addEventListener('storage', (e) => {
    if (e.key === THEME_KEY) useShell.setState({ theme: readTheme({ getItem: () => e.newValue }) });
  });
