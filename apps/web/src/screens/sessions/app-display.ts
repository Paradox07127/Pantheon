import { useSyncExternalStore } from 'react';
import { create } from 'zustand';
import { toolState, type ToolItem, type ToolState, type Transcript } from '../../data/transcript';

type AppMode = 'inline' | 'pip' | 'fullscreen';

interface AppPlace {
  call: string;
  mode: 'pip' | 'fullscreen';
  hidden?: boolean;
  back?: 'pip';
}

export type AppPlaces = Readonly<Record<string, AppPlace>>;

const without = (places: AppPlaces, session: string): AppPlaces => {
  const { [session]: _gone, ...rest } = places;
  return rest;
};

export function placeApp(
  places: AppPlaces,
  session: string,
  call: string,
  mode: AppMode,
): AppPlaces {
  const now = places[session];
  if (mode === 'inline') return now?.call === call ? without(places, session) : places;
  if (mode === 'pip') return { ...places, [session]: { call, mode } };
  const docked = now?.call === call && now.mode === 'pip' && !now.hidden;
  return { ...places, [session]: { call, mode, ...(docked && { back: 'pip' as const }) } };
}

export function toggleDock(places: AppPlaces, session: string): AppPlaces {
  const now = places[session];
  if (now?.mode !== 'pip') return places;
  return {
    ...places,
    [session]: { call: now.call, mode: 'pip', ...(!now.hidden && { hidden: true }) },
  };
}

export function escapeFullscreen(places: AppPlaces, session: string, key: string): AppPlaces {
  const now = places[session];
  if (key !== 'Escape' || now?.mode !== 'fullscreen') return places;
  return now.back
    ? { ...places, [session]: { call: now.call, mode: 'pip' } }
    : without(places, session);
}

export function appModeOf(places: AppPlaces, session: string, call: string): AppMode {
  const now = places[session];
  return now?.call === call && !now.hidden ? now.mode : 'inline';
}

export interface AppCall {
  item: ToolItem;
  state: ToolState;
}

export function appCallsOf(view: Transcript): AppCall[] {
  const calls = view.turns.flatMap((turn) => {
    const ended = turn.end !== null || !['running', 'queued'].includes(turn.turn.state);
    return turn.items.flatMap((item) =>
      item.kind === 'tool' && item.app ? [{ item, state: toolState(item, ended) }] : [],
    );
  });
  for (const item of view.loose.items)
    if (item.kind === 'tool' && item.app) calls.push({ item, state: toolState(item, true) });
  return calls;
}

const NO_CALLS: readonly AppCall[] = [];

interface AppDisplay {
  places: AppPlaces;
  calls: Readonly<Record<string, readonly AppCall[]>>;
  reloads: Readonly<Record<string, number>>;
  hosted: string | null;
  place(session: string, call: string, mode: AppMode): void;
  toggleDock(session: string): void;
  escape(session: string, key: string): boolean;
  reload(call: string): void;
  setCalls(session: string, calls: readonly AppCall[]): void;
  host(session: string | null): void;
}

export const appDisplay = create<AppDisplay>((set, get) => ({
  places: {},
  calls: {},
  reloads: {},
  hosted: null,
  place: (session, call, mode) => set({ places: placeApp(get().places, session, call, mode) }),
  toggleDock: (session) => set({ places: toggleDock(get().places, session) }),
  escape: (session, key) => {
    const places = escapeFullscreen(get().places, session, key);
    if (places === get().places) return false;
    set({ places });
    return true;
  },
  reload: (call) => set({ reloads: { ...get().reloads, [call]: (get().reloads[call] ?? 0) + 1 } }),
  setCalls: (session, calls) => {
    const before = get().calls[session] ?? NO_CALLS;
    const same =
      before.length === calls.length &&
      before.every((c, i) => c.item === calls[i]!.item && c.state === calls[i]!.state);
    if (!same) set({ calls: { ...get().calls, [session]: calls } });
  },
  host: (session) => set({ hosted: session }),
}));

export function useAppDisplay<T>(select: (state: AppDisplay) => T): T {
  const read = () => select(appDisplay.getState());
  return useSyncExternalStore(appDisplay.subscribe, read, read);
}
