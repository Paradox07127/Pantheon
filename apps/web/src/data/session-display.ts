import { storedValue } from './stored-value';

export const SESSION_DISPLAY_KEY = 'pantheon.session-display.v1';

export type StateMotion = 'all' | 'waiting' | 'off';
export type TimelineShow = 'labels' | 'marks' | 'off';
export type OverviewStart = 'open' | 'folded' | 'off';
export type RunningSend = 'queue' | 'steer';
export type VendorMarks = 'brand' | 'mono';

export interface SessionDisplay {
  state_motion: StateMotion;
  timeline: TimelineShow;
  overview: OverviewStart;
  plan_bar: boolean;
  running_send: RunningSend;
  reasoning: boolean;
  vendor_marks: VendorMarks;
  context_usage: boolean;
}

export const DEFAULT_SESSION_DISPLAY: SessionDisplay = {
  state_motion: 'all',
  timeline: 'labels',
  overview: 'open',
  plan_bar: true,
  running_send: 'queue',
  reasoning: true,
  vendor_marks: 'brand',
  context_usage: true,
};

const STATE_MOTIONS: readonly StateMotion[] = ['all', 'waiting', 'off'];
const TIMELINES: readonly TimelineShow[] = ['labels', 'marks', 'off'];
const OVERVIEWS: readonly OverviewStart[] = ['open', 'folded', 'off'];

const parse = (raw: string | null): unknown => {
  try {
    return JSON.parse(raw ?? 'null');
  } catch {
    return null;
  }
};

export function readSessionDisplay(raw: string | null): SessionDisplay {
  const value = parse(raw) as {
    state_motion?: unknown;
    timeline?: unknown;
    overview?: unknown;
    plan_bar?: unknown;
    running_send?: unknown;
    reasoning?: unknown;
    vendor_marks?: unknown;
    context_usage?: unknown;
  } | null;
  return {
    state_motion: STATE_MOTIONS.find((m) => m === value?.state_motion) ?? 'all',
    timeline: TIMELINES.find((m) => m === value?.timeline) ?? 'labels',
    overview: OVERVIEWS.find((m) => m === value?.overview) ?? 'open',
    plan_bar: value?.plan_bar !== false,
    running_send: value?.running_send === 'steer' ? 'steer' : 'queue',
    reasoning: value?.reasoning !== false,
    vendor_marks: value?.vendor_marks === 'mono' ? 'mono' : 'brand',
    context_usage: value?.context_usage !== false,
  };
}

export function applySessionDisplay(
  display: SessionDisplay,
  dataset: Record<string, string | undefined>,
) {
  dataset.stateMotion = display.state_motion;
}

const stored = storedValue({
  key: SESSION_DISPLAY_KEY,
  read: readSessionDisplay,
  fallback: DEFAULT_SESSION_DISPLAY,
  follow: true,
});
export const getSessionDisplay = stored.get;

export function setSessionDisplay(patch: Partial<SessionDisplay>) {
  stored.set({ ...stored.get(), ...patch });
}

export function useSessionDisplay(): SessionDisplay {
  return stored.useValue();
}
