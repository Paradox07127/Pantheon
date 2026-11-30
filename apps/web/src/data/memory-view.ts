import { create } from 'zustand';
import type { GraphKind } from '../screens/memory/graph-layout';
import { useCurrentProject } from './current-project';

interface MemoryViewState {
  selectedId: string | null;
  graphNode: string | null;
  query: string;
  hiddenKinds: readonly GraphKind[];
  showTags: boolean;
  depth: 1 | 2;
  select: (id: string | null) => void;
  focusGraphNode: (id: string) => void;
  setQuery: (query: string) => void;
  showKind: (kind: GraphKind, shown: boolean) => void;
  setShowTags: (showTags: boolean) => void;
  setDepth: (depth: 1 | 2) => void;
}

export const useMemoryView = create<MemoryViewState>((set) => ({
  selectedId: null,
  graphNode: null,
  query: '',
  hiddenKinds: [],
  showTags: false,
  depth: 1,
  select: (selectedId) => set({ selectedId, graphNode: null }),
  focusGraphNode: (graphNode) => set({ graphNode }),
  setQuery: (query) => set({ query }),
  showKind: (kind, shown) =>
    set((s) => ({
      hiddenKinds: [...s.hiddenKinds.filter((k) => k !== kind), ...(shown ? [] : [kind])],
    })),
  setShowTags: (showTags) => set({ showTags }),
  setDepth: (depth) => set({ depth }),
}));

useCurrentProject.subscribe((now, before) => {
  if (now.projectId !== before.projectId)
    useMemoryView.setState({ selectedId: null, graphNode: null, query: '' });
});
