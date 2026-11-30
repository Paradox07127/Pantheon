import { create } from 'zustand';
import type { BoardSnapshot } from '@pantheon/protocol';
import { reportStorageFailure, writeStorage } from './local-storage';
import { visibleProjects } from './projects';

type Project = BoardSnapshot['projects'][number];

const CURRENT_PROJECT_KEY = 'pantheon.currentProject';

export function windowProjectId(): string | null {
  const context = globalThis.window?.pantheon?.windowContext?.();
  return context && context.kind !== 'main' ? (context.project_id ?? null) : null;
}

export function readCurrentProjectId(storage?: Pick<Storage, 'getItem'>): string | null {
  try {
    return (storage ?? localStorage).getItem(CURRENT_PROJECT_KEY);
  } catch {
    return null;
  }
}

export function writeCurrentProjectId(project_id: string, storage?: Pick<Storage, 'setItem'>) {
  try {
    (storage ?? localStorage).setItem(CURRENT_PROJECT_KEY, project_id);
  } catch {
    reportStorageFailure();
  }
}

interface CurrentProjectState {
  projectId: string | null;
  choose: (project_id: string) => void;
  clear: () => void;
}

export const useCurrentProject = create<CurrentProjectState>((set) => ({
  projectId: windowProjectId() ?? readCurrentProjectId(),
  choose: (projectId) => {
    if (windowProjectId()) return;
    writeCurrentProjectId(projectId);
    set({ projectId });
  },
  clear: () => {
    if (windowProjectId()) return;
    writeStorage(CURRENT_PROJECT_KEY, null);
    set({ projectId: null });
  },
}));

export function currentProject(
  board: BoardSnapshot | null,
  storedId: string | null,
): Project | null {
  if (!board) return null;
  const projects = visibleProjects(board.projects);
  const stored = projects.find((p) => p.id === storedId);
  if (windowProjectId()) return stored ?? null;
  return stored ?? (projects.length === 1 ? projects[0]! : null);
}
