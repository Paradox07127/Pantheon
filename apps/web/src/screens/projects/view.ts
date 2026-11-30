import { create } from 'zustand';

interface ProjectsView {
  opening: boolean;
  setOpening: (opening: boolean) => void;
}

export const useProjectsView = create<ProjectsView>((set) => ({
  opening: false,
  setOpening: (opening) => set({ opening }),
}));
