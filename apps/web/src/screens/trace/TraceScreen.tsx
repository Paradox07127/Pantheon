import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Menu } from '@base-ui/react/menu';
import { Radio } from '@base-ui/react/radio';
import { RadioGroup } from '@base-ui/react/radio-group';
import { Tabs } from '@base-ui/react/tabs';
import { ArrowLeft, Check, ClipboardList, ListFilter } from 'lucide-react';
import { ReadStatus } from '../../components/ReadStatus';
import { Skeleton as Placeholder } from '../../components/Skeleton';
import { TopBar } from '../../components/TopBar';
import type { TraceTimeEvidence } from '@pantheon/domain';
import type {
  ProjectHeatmap,
  ProjectTimeline,
  ProjectTrace,
  WorkbenchSession,
} from '@pantheon/protocol';
import { useEventHistory } from '../../data/logs';
import {
  laneWallMs,
  stateIntervals,
  useProjectCollab,
  useProjectHeatmap,
  useProjectTimeline,
  useProjectTrace,
  useSessionTrace,
  useTraceTime,
  useTurnSteps,
  waitingMs,
} from '../../data/trace';
import { runCommand } from '../../data/commands';
import { useDecisionsToday } from '../../data/decisions-for-user';
import { reasonText, useNow } from '../../data/needs-you';
import { TURN_HOLDING_STATES } from '../sessions/session-groups';
import { useSessionList } from '../../data/workbench-sessions';
import { t } from '../../i18n';
import { listedTitle } from '../../lib/daemon-text';
import { useShortcut } from '../../lib/shortcuts';
import { useDelayed } from '../../lib/use-delayed';
import { SCREEN_NAMES } from '../../screens';
import { Failure, Skeleton } from '../../components/PanelBoundary';
import { Empty, useSize } from '../../components/ChartParts';
import { dayText, durationText } from '../../lib/time-text';

import { runtimeName } from '../../components/RuntimeGlyph';
import { tokenText } from '../../lib/number-text';
import { ActivityList, KIND_TEXT } from './ActivityList';
import {
  dayName,
  dayOf,
  dayWindow,
  eventWindow,
  firstError,
  hourWindow,
  presetWindow,
  replayTotals,
  keepTraceEvent,
  namedLanes,
  sessionPurposes,
  traceEvents,
  TRACE_EVENT_KINDS,
  type TraceEvent,
  type TraceEventKind,
  type ReplayMode,
  type ReplaySpeed,
  type TracePreset,
  type TraceSteps,
  type TraceWindow,
  NO_SUBAGENTS,
  untitledText,
  type Lane,
  type Picked,
} from './model';
import { useShell, type TraceTab } from '../../store';
import { RunsView } from '../runtime/RuntimeScreen';
import { ReplayModeControl, ReplaySpeedControl } from './Replay';
import { StepReplay } from './StepReplay';
import { AnalyzeMenu } from './AnalyzeMenu';
import { ApprovedForYou } from './ApprovedForYou';
import { WorkflowPath } from './WorkflowPath';
import { type ReviewRange, StatusReview } from './StatusReview';
import { RuntimePanel } from './RuntimeDiagnostics';
import { TraceTimeChart } from './TraceTimeChart';
import { EventTable } from './EventTable';
import { Lanes } from './Lanes';
import { Heatmap, HourHeatmap } from './Heatmaps';
import { Analysis } from './Analysis';
import './trace.css';
import './trace-bar.css';

/** Activity bucket of a one-day window. */
const DAY_BUCKET_MS = 900_000;
/** Below this screen width the session analysis lies over the lanes. */
const SIDE_MIN_PX = 1000;
/** How often the windows that run up to now move on without new events. */
const CLOCK_MS = 60_000;

const TABS: { tab: TraceTab; label: string }[] = [
  {
    tab: 'timeline',
    get label() {
      return t({ id: 'trace.tab.timeline', defaultMessage: 'Timeline' });
    },
  },
  {
    tab: 'runs',
    get label() {
      return t({ id: 'trace.tab.runs', defaultMessage: 'Runs' });
    },
  },
  {
    tab: 'activity',
    get label() {
      return t({ id: 'trace.tab.activity', defaultMessage: 'Activity' });
    },
  },
  {
    tab: 'diagnose',
    get label() {
      return t({ id: 'trace.tab.diagnose', defaultMessage: 'Diagnose' });
    },
  },
  {
    tab: 'approved',
    get label() {
      return t({ id: 'trace.tab.approved', defaultMessage: 'Decided for you' });
    },
  },
  {
    tab: 'workflow',
    get label() {
      return t({ id: 'trace.tab.workflow', defaultMessage: 'Workflow' });
    },
  },
];
type Mode = 'timeline' | 'heatmap';
type HeatDays = '7' | '30' | '90';
type HeatBy = 'session' | 'hour';
const MODES: { mode: Mode; label: string }[] = [
  {
    mode: 'timeline',
    get label() {
      return t({ id: 'trace.mode.timeline', defaultMessage: 'Timeline' });
    },
  },
  {
    mode: 'heatmap',
    get label() {
      return t({ id: 'trace.mode.heatmap', defaultMessage: 'Heatmap' });
    },
  },
];
const HEAT_RANGES: HeatDays[] = ['7', '30', '90'];
/** Heatmap days whose commits cover a preset window. */
const COMMIT_DAYS: Record<TracePreset, HeatDays> = {
  '1h': '7',
  '24h': '7',
  '7d': '7',
  '30d': '30',
};
const HEAT_BYS: { by: HeatBy; label: string }[] = [
  {
    by: 'session',
    get label() {
      return t({ id: 'trace.heatBy.session', defaultMessage: 'Session' });
    },
  },
  {
    by: 'hour',
    get label() {
      return t({ id: 'trace.heatBy.hour', defaultMessage: 'Hour' });
    },
  },
];
const PRESETS: { preset: TracePreset; label: string }[] = [
  {
    preset: '1h',
    get label() {
      return t({ id: 'trace.preset.hour', defaultMessage: '1 hour' });
    },
  },
  {
    preset: '24h',
    get label() {
      return t({ id: 'trace.preset.day', defaultMessage: '24 hours' });
    },
  },
  {
    preset: '7d',
    get label() {
      return t({ id: 'trace.preset.week', defaultMessage: '7 days' });
    },
  },
  {
    preset: '30d',
    get label() {
      return t({ id: 'trace.preset.month', defaultMessage: '30 days' });
    },
  },
];
const presetText = (preset: TracePreset) => PRESETS.find((p) => p.preset === preset)!.label;
/** The window read while the timeline's opening window is still to be fitted. */
const WIDEST_PRESET: TracePreset = '30d';
/** The smallest preset whose window holds every turn the trace read; the widest without one. */
const fitPreset = (trace: ProjectTrace, now: number): TracePreset => {
  const starts = trace.lanes.flatMap((row) =>
    row.turns.flatMap((turn) => (turn.start === null ? [] : [turn.start])),
  );
  if (!starts.length) return WIDEST_PRESET;
  const first = Math.min(...starts);
  return PRESETS.find((p) => presetWindow(p.preset, now).from <= first)?.preset ?? WIDEST_PRESET;
};
/** The window the runs and diagnose tabs read, apart from the timeline's. */
type Period = '1h' | 'today' | 'all';
const PERIODS: { period: Period; label: string }[] = [
  {
    period: '1h',
    get label() {
      return t({ id: 'trace.preset.hour', defaultMessage: '1 hour' });
    },
  },
  {
    period: 'today',
    get label() {
      return t({ id: 'trace.bar.today', defaultMessage: 'Today' });
    },
  },
  {
    period: 'all',
    get label() {
      return t({ id: 'trace.bar.all', defaultMessage: 'All' });
    },
  },
];
/** Activity bucket of all time; the widest a project trace takes. */
const ALL_BUCKET_MS = 86_400_000;
const periodWindow = (period: Period, now: number): { from: number; bucketMs: number } =>
  period === '1h'
    ? presetWindow('1h', now)
    : period === 'today'
      ? { from: new Date(now).setHours(0, 0, 0, 0), bucketMs: DAY_BUCKET_MS }
      : { from: 0, bucketMs: ALL_BUCKET_MS };
type RunsView = 'now' | 'history';
/** Sessions a listing counts as running now. */

/** Git commits a session is known to have made within the trace's window. */
const sessionCommits = (
  commits: ProjectHeatmap['commits'],
  trace: ProjectTrace,
  until: number | null = null,
) => {
  const from = Date.parse(trace.from);
  const to = until ?? Date.parse(trace.to);
  return commits.filter((c) => c.lane_key !== null && c.at >= from && c.at <= to).length;
};

/**
 * A cell of the screen's number row, its label over its value and a dot of the status it counts;
 * a null value is still being read and holds the cell's place.
 */
const kpi = (label: string, value: string | null, dot?: 'bad' | 'wait', spoken = value) => (
  <div
    key={label}
    className="trc-kpi"
    role="img"
    aria-label={spoken === null ? label : `${label} ${spoken}`}
    aria-busy={value === null || undefined}
  >
    <span aria-hidden="true">{label}</span>
    <b aria-hidden="true">
      {value ?? <Placeholder style={{ width: 32, height: 20 }} />}
      {dot && <i className="trc-kdot" data-tone={dot} />}
    </b>
  </div>
);

/** The window's tokens: a dash when no turn reported usage, a known part with a plus when count turns did not. */
function tokensKpi(tokens: number, count: number) {
  const label = t({ id: 'trace.stat.tokens', defaultMessage: 'Tokens' });
  if (count === 0) return kpi(label, tokenText(tokens));
  if (tokens === 0)
    return kpi(
      label,
      '—',
      undefined,
      t(
        {
          id: 'trace.stat.tokensUnreported',
          defaultMessage:
            '{count, plural, one {# turn did not report usage} other {# turns did not report usage}}',
        },
        { count },
      ),
    );
  return kpi(
    label,
    `${tokenText(tokens)}+`,
    undefined,
    t(
      {
        id: 'trace.stat.tokensPartial',
        defaultMessage:
          '{tokens}, and {count, plural, one {# turn did not report usage} other {# turns did not report usage}}',
      },
      { tokens: tokenText(tokens), count },
    ),
  );
}

/** Every session of the project, Pantheon's and the CLI's, by turn over a window or by day. */
export function TraceScreen({
  projectId,
  sessions,
}: {
  projectId: string | null;
  sessions: readonly WorkbenchSession[] | null;
}) {
  return <TraceView key={projectId ?? ''} projectId={projectId} sessions={sessions} />;
}

function TraceView({
  projectId,
  sessions: listed,
}: {
  projectId: string | null;
  sessions: readonly WorkbenchSession[] | null;
}) {
  const tab = useShell((s) => s.traceTab);
  const setTab = useShell((s) => s.setTraceTab);
  const runsView = useShell((s) => s.runsView);
  const runsSession = useShell((s) => s.runsSession);
  const [period, setPeriod] = useState<Period>('today');
  const [mode, setMode] = useState<Mode>('timeline');
  // The session whose step replay shows in place of the timeline.
  const [replaying, setReplaying] = useState<string | null>(null);
  const [speed, setSpeed] = useState<ReplaySpeed>(1);
  const [replayMode, setReplayMode] = useState<ReplayMode>('event');
  // The time the numbers and the event table show while the timeline replays; null at now.
  const [replayAt, setReplayAt] = useState<number | null>(null);
  // Event kinds the event table leaves out.
  const [hidden, setHidden] = useState<ReadonlySet<TraceEventKind>>(() => new Set());
  const [shownEvent, setShownEvent] = useState<string | null>(null);
  const [day, setDay] = useState<string | null>(null);
  const [heatDays, setHeatDays] = useState<HeatDays>('30');
  const [heatBy, setHeatBy] = useState<HeatBy>('session');
  const [range, setRange] = useState<TraceWindow | null>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [focus, setFocus] = useState<string | null>(null);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [recap, setRecap] = useState(false);
  const [recapRange, setRecapRange] = useState<ReviewRange>('today');
  // Null until the timeline's opening window is fitted to the first trace read.
  const [preset, setPreset] = useState<TracePreset | null>(null);
  const readPreset = preset ?? WIDEST_PRESET;
  // The turn whose steps are open; its ids are kept apart, not parsed back out of the row key.
  const [steps, setSteps] = useState<{ lane: string; turn: string } | null>(null);
  const pending = useRef<string | null>(null);
  const main = useRef<HTMLDivElement | null>(null);
  const panel = useRef<HTMLElement | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const now = useNow(CLOCK_MS);
  const dayBounds = day ? dayWindow(day) : null;
  const periodShown = tab === 'runs' || tab === 'diagnose';
  const bounds = periodShown
    ? { ...periodWindow(period, now), to: null }
    : dayBounds
      ? {
          from: dayBounds.from,
          // Today runs up to now, not to the coming midnight.
          to: dayBounds.to > now ? null : dayBounds.to,
          bucketMs: DAY_BUCKET_MS,
        }
      : { ...presetWindow(readPreset, now), to: null };
  const heatShown = tab === 'timeline' && mode === 'heatmap';
  const lanesShown = tab === 'timeline' && !heatShown;
  const trace = useProjectTrace(projectId, bounds);
  const time = useTraceTime(
    tab === 'diagnose' || lanesShown ? projectId : null,
    undefined,
    bounds,
    now,
  );
  const timeline = useProjectTimeline(lanesShown ? projectId : null, bounds.from);
  // A moved window keeps the last state intervals on screen while the next ones load.
  const [keptLine, setKeptLine] = useState<ProjectTimeline | null>(null);
  if (timeline.data && keptLine !== timeline.data) setKeptLine(timeline.data);
  const shownLine = timeline.data ?? (timeline.loading ? keptLine : null);
  const intervals = useMemo(() => shownLine && stateIntervals(shownLine), [shownLine]);
  const lineSettled = !!intervals || !!timeline.error;
  const laneTimes = useMemo(
    () => laneWallMs(lanesShown ? time.data : null),
    [lanesShown, time.data],
  );
  const heat = useProjectHeatmap(
    projectId,
    heatShown ? heatDays : day ? '90' : COMMIT_DAYS[readPreset],
  );
  const history = useEventHistory({
    key: projectId && `trace:${projectId}`,
    project_id: projectId,
    after: 0,
    keep: keepTraceEvent,
  });
  const sessions = useSessionList(projectId);
  const events = useMemo(() => history.events && traceEvents(history.events), [history.events]);
  // A window the clock moved keeps its last trace on screen while the next one loads.
  if (preset === null && !periodShown && !day && trace.data) setPreset(fitPreset(trace.data, now));
  const scope = `${projectId}:${periodShown ? `period:${period}` : (day ?? readPreset)}`;
  const [kept, setKept] = useState<{
    scope: string;
    data: ProjectTrace;
    readAt?: number | null;
  } | null>(null);
  if (trace.data && (kept?.data !== trace.data || kept.scope !== scope))
    setKept({ scope, data: trace.data, readAt: trace.readAt });
  const readTrace = trace.data ?? (trace.loading && kept?.scope === scope ? kept.data : null);
  const purposes = useMemo(
    () => (history.events ? sessionPurposes(history.events) : null),
    [history.events],
  );
  const shownTrace = useMemo(
    () => (readTrace && purposes ? namedLanes(readTrace, purposes, runtimeName) : readTrace),
    [readTrace, purposes],
  );
  const { reload: reloadTrace } = trace;
  const { reload: reloadHeat } = heat;
  const clock = useRef({ now, from: bounds.from });
  useEffect(() => {
    const was = clock.current;
    clock.current = { now, from: bounds.from };
    if (was.now === now) return;
    // A moved start already reads again.
    if (bounds.to === null && was.from === bounds.from) reloadTrace();
    if (new Date(was.now).toDateString() !== new Date(now).toDateString()) reloadHeat();
  }, [now, bounds.from, bounds.to, reloadTrace, reloadHeat]);
  const turnSteps = useTurnSteps(projectId, steps?.lane ?? null, steps?.turn ?? null);
  const stepSpans = turnSteps.data?.spans;
  const shownSteps = useMemo(
    (): TraceSteps | null =>
      steps && stepSpans ? { turnKey: `${steps.lane}/${steps.turn}`, spans: stepSpans } : null,
    [steps, stepSpans],
  );
  const [measure, size] = useSize();
  // The external session being taken over, and why the last take-over failed.
  const [adopting, setAdopting] = useState<string | null>(null);
  const [adoptFailure, setAdoptFailure] = useState<{ lane: Lane; text: string } | null>(null);
  const adopt = async (lane: Lane) => {
    if (!projectId || adopting) return;
    setAdopting(lane.key);
    setAdoptFailure(null);
    const result = await runCommand(
      'session.adopt',
      { project_id: projectId, runtime: lane.runtime, native_session_id: lane.native_id },
      null,
    );
    setAdopting(null);
    if (!result.ok) return setAdoptFailure({ lane, text: reasonText(result.error.code) });
    const id = (result.value as { id?: unknown } | null)?.id;
    if (typeof id === 'string') useShell.getState().openSession(id);
  };

  const pickedKey = picked?.key ?? null;
  useLayoutEffect(() => {
    if (!pickedKey) return;
    const active = document.activeElement;
    if (panel.current?.contains(active)) return;
    opener.current = active instanceof HTMLElement && active !== document.body ? active : null;
  }, [pickedKey]);
  // Focus inside the panel goes back to the control that opened it, else to the lanes.
  const closeAnalysis = useCallback(() => {
    if (panel.current?.contains(document.activeElement))
      (opener.current?.isConnected ? opener.current : main.current)?.focus({ preventScroll: true });
    setPicked(null);
  }, []);

  useEffect(() => {
    if (!recap && (replaying || (!picked && !range))) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (recap) setRecap(false);
      else if (picked) closeAnalysis();
      else setRange(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [recap, replaying, picked, range, closeAnalysis]);

  const data = lanesShown ? shownTrace : null;
  const error = data && firstError(data);
  const toggle = (key: string) => {
    if (open.has(key) && steps?.lane === key) setSteps(null);
    setOpen((now) => {
      const next = new Set(now);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };
  const toggleSteps = (lane: string, turn: string) =>
    setSteps((now) => (now?.lane === lane && now.turn === turn ? null : { lane, turn }));
  const showError = () => {
    if (!error) return;
    const key = error.turnId === null ? error.laneKey : `${error.laneKey}/${error.turnId}`;
    pending.current = key;
    setFocus(key);
    setRange(null);
    setOpen((now) => new Set(now).add(error.laneKey));
  };
  const openDay = (lane: Picked, at: string) => {
    pending.current = lane.key;
    setMode('timeline');
    setDay(at);
    setRange(null);
    setOpen((now) => new Set(now).add(lane.key));
    setPicked(lane);
  };
  const openHour = (at: string, hour: number) => {
    const { from, to } = hourWindow(at, hour);
    const end = Math.min(to, Date.now());
    setMode('timeline');
    setDay(at);
    // Today's trace ends at now; an hour still to come opens the day so far.
    setRange(end > from ? { from, to: end } : null);
  };
  const replayFrom = useCallback((key: string) => {
    pending.current = key;
    setFocus(key);
    setReplaying(key);
  }, []);
  // The timeline comes back on its view, scrolled to the replayed session's row.
  const closeReplay = () => {
    pending.current = replaying;
    setReplaying(null);
  };
  const pickPreset = (next: TracePreset) => {
    setDay(null);
    setRange(null);
    setPreset(next);
  };

  const sessionList = sessions.data;
  const titles = useMemo(() => {
    const byId = new Map<string, string>();
    for (const lane of shownTrace?.lanes ?? [])
      byId.set(lane.lane.session_id ?? lane.lane.key, listedTitle(lane.lane));
    for (const session of sessionList ?? []) byId.set(session.id, listedTitle(session));
    return byId;
  }, [shownTrace, sessionList]);
  const titleOf = useCallback((id: string) => (titles.get(id) ?? id) || untitledText(), [titles]);
  const sessionsById = useMemo(
    () => new Map((sessionList ?? []).map((s) => [s.id, s])),
    [sessionList],
  );
  const full = shownTrace && { from: Date.parse(shownTrace.from), to: Date.parse(shownTrace.to) };
  const collab = useProjectCollab(lanesShown ? projectId : null, full);
  // The now column reads calls from the picked lane's spans only.
  const pickedTrace = useSessionTrace(lanesShown ? projectId : null, picked?.key ?? null);
  const windowEvents = useMemo(() => {
    if (!shownTrace || !events) return null;
    const [from, to] = [Date.parse(shownTrace.from), Date.parse(shownTrace.to)];
    return events.filter((e) => e.at >= from && e.at <= to);
  }, [events, shownTrace]);
  const eventKinds = TRACE_EVENT_KINDS.filter((kind) => windowEvents?.some((e) => e.kind === kind));
  const tableEvents = useMemo(
    () => windowEvents?.filter((e) => !hidden.has(e.kind)) ?? null,
    [windowEvents, hidden],
  );
  const shownEvents = useMemo(
    () =>
      tableEvents && replayAt !== null ? tableEvents.filter((e) => e.at <= replayAt) : tableEvents,
    [tableEvents, replayAt],
  );
  const toggleKind = (kind: TraceEventKind) =>
    setHidden((now) => {
      const next = new Set(now);
      if (!next.delete(kind)) next.add(kind);
      return next;
    });
  const showEvent = (event: TraceEvent) => {
    if (!shownTrace || !full) return;
    setShownEvent(event.id);
    setRange(eventWindow(event.at, range, full));
    const lane = shownTrace.lanes.find(
      (l) => l.lane.key === event.sessionId || l.lane.session_id === event.sessionId,
    );
    if (!lane) return;
    pending.current = lane.lane.key;
    setFocus(lane.lane.key);
  };

  const showRuntimeEvidence = (finding: {
    lane_key?: string;
    turn_id?: string;
    span_id?: string;
    at: number;
  }) => {
    if (!shownTrace || !full || !finding.lane_key) return;
    setTab('timeline');
    setReplaying(null);
    setMode('timeline');
    setRange(eventWindow(finding.at, range, full));
    const lane = shownTrace.lanes.find((row) => row.lane.key === finding.lane_key);
    if (!lane) {
      if (!finding.lane_key.startsWith('native:'))
        useShell.getState().openSession(finding.lane_key);
      return;
    }
    setPicked(null);
    setFocus(lane.lane.key);
    pending.current = lane.lane.key;
    const turn = lane.turns.find((row) => row.id === finding.turn_id);
    setSteps(turn ? { lane: lane.lane.key, turn: turn.id } : null);
    if (turn) {
      setOpen((current) => new Set(current).add(lane.lane.key));
      pending.current = `${lane.lane.key}/${turn.id}${finding.span_id ? '/' + finding.span_id : ''}`;
      setFocus(pending.current);
    }
  };
  const showOnDay = (spot: {
    lane_key: string;
    turn_id?: string;
    span_id?: string;
    at: number;
  }) => {
    setTab('timeline');
    setReplaying(null);
    setDay(dayOf(spot.at));
    setRange(null);
    setMode('timeline');
    setPicked(null);
    if (spot.turn_id) {
      setOpen((current) => new Set(current).add(spot.lane_key));
      setSteps({ lane: spot.lane_key, turn: spot.turn_id });
    }
    const key = spot.turn_id
      ? `${spot.lane_key}/${spot.turn_id}${spot.span_id ? '/' + spot.span_id : ''}`
      : spot.lane_key;
    pending.current = key;
    setFocus(key);
  };
  const showSessionTimeEvidence = (evidence: TraceTimeEvidence) => {
    if (!full || evidence.at < full.from || evidence.at > full.to) return showOnDay(evidence);
    showRuntimeEvidence(evidence);
  };
  // The diagnose window is not the timeline's, so a finding opens on its own day.
  const showFinding = (finding: Parameters<typeof showRuntimeEvidence>[0]) => {
    const laneKey = finding.lane_key;
    if (!shownTrace || !laneKey) return;
    if (shownTrace.lanes.some((row) => row.lane.key === laneKey))
      showOnDay({ ...finding, lane_key: laneKey });
    else if (!laneKey.startsWith('native:')) useShell.getState().openSession(laneKey);
  };
  const runningNow = listed?.filter((s) => TURN_HOLDING_STATES.has(s.state)).length ?? 0;
  // The range applies to the runs tab's history view only.
  const periodHeld = tab === 'runs' && runsView === 'now';
  const setRunsView = (view: RunsView) => useShell.setState({ runsView: view });
  useShortcut(
    'trace-view',
    () => setRunsView(runsView === 'now' ? 'history' : 'now'),
    tab === 'runs',
  );
  useShortcut('trace-all', () => setPeriod('all'), periodShown && !periodHeld);
  // All time starts at its first turn; without one it names no window.
  const turnStarts =
    shownTrace?.lanes.flatMap((row) =>
      row.turns.flatMap((turn) => (turn.start === null ? [] : [turn.start])),
    ) ?? [];
  const lanesWindow = lanesShown && full ? (range ?? full) : null;
  const windowEnd = lanesWindow ? lanesWindow.to : shownTrace && Date.parse(shownTrace.to);
  const windowStart = lanesWindow
    ? lanesWindow.from
    : shownTrace && (period === 'all' ? Math.min(...turnStarts) : Date.parse(shownTrace.from));
  const windowText =
    windowEnd !== null && windowStart !== null && Number.isFinite(windowStart)
      ? t(
          { id: 'trace.bar.window', defaultMessage: '{from} to {to}' },
          {
            from: dayText(windowStart, windowEnd, { time: true }),
            to: dayText(windowEnd, windowEnd, { time: true }),
          },
        )
      : null;

  const indexing =
    data?.indexing && data.indexing.done_files < data.indexing.total_files ? data.indexing : null;
  const totalsAt = useMemo(
    () => data && replayTotals(data, { from: Date.parse(data.from), to: Date.parse(data.to) }),
    [data],
  );
  const asOf = replayAt !== null && totalsAt ? totalsAt(replayAt) : null;
  const commits = data && heat.data && sessionCommits(heat.data.commits, data, replayAt);
  const gateFailures =
    windowEvents?.filter((e) => e.what === 'gate_failed' && (replayAt === null || e.at <= replayAt))
      .length ?? null;
  const waited = full && intervals ? waitingMs(intervals, full.from, replayAt ?? full.to) : null;
  // Shown data a read is already replacing gets its status bar only once that read runs long.
  const traceReading = !!(trace.loading || trace.refreshing);
  const heatReading = !!(heat.loading || heat.refreshing);
  const lineReading = !!(timeline.loading || timeline.refreshing);
  const traceSlow = useDelayed(traceReading);
  const heatSlow = useDelayed(heatReading);
  const lineSlow = useDelayed(lineReading);
  const approvedToday = useDecisionsToday(projectId ? [projectId] : [])[projectId ?? ''] ?? 0;

  const tabList = (
    <Tabs.List
      className="tb-tabs"
      aria-label={t({ id: 'trace.tabs.label', defaultMessage: 'Trace views' })}
    >
      {TABS.map((v) => (
        <Tabs.Tab key={v.tab} className="tb-tab" value={v.tab}>
          {v.tab === 'approved' && approvedToday > 0 ? (
            <>
              {v.label}
              <span className="tb-ct">{approvedToday}</span>
            </>
          ) : (
            v.label
          )}
        </Tabs.Tab>
      ))}
    </Tabs.List>
  );
  const recapName = t({ id: 'trace.recap.title', defaultMessage: 'Recap' });
  const recapButton = projectId && (
    <button
      type="button"
      className="btn ghost sm"
      aria-label={recapName}
      title={recapName}
      aria-pressed={recap}
      onClick={() => setRecap((on) => !on)}
    >
      <ClipboardList className="ic-sm" aria-hidden="true" />
      <span className="tb-lbl">{recapName}</span>
    </button>
  );
  const recapPanel = recap && projectId && (
    <StatusReview
      projectId={projectId}
      titleOf={titleOf}
      hasSession={(id) => sessionsById.has(id)}
      range={recapRange}
      onRange={setRecapRange}
      onClose={() => setRecap(false)}
    />
  );
  if (tab === 'approved')
    return (
      <Tabs.Root className="tb-pg" value={tab} onValueChange={(value) => setTab(value as TraceTab)}>
        <ApprovedForYou projectId={projectId} tabs={tabList} end={recapButton} />
        {recapPanel}
      </Tabs.Root>
    );
  if (tab === 'workflow')
    return (
      <Tabs.Root className="tb-pg" value={tab} onValueChange={(value) => setTab(value as TraceTab)}>
        <TopBar title={SCREEN_NAMES.trace}>
          {tabList}
          <div className="tb-end">{recapButton}</div>
        </TopBar>
        <main className="trc">
          <Tabs.Panel className="trc-body" value={tab}>
            {projectId ? <WorkflowPath key={projectId} projectId={projectId} /> : <Skeleton />}
          </Tabs.Panel>
        </main>
        {recapPanel}
      </Tabs.Root>
    );
  return (
    <Tabs.Root className="tb-pg" value={tab} onValueChange={(value) => setTab(value as TraceTab)}>
      <TopBar title={SCREEN_NAMES.trace}>
        {tabList}
        {lanesShown && replaying && (
          <button type="button" className="btn ghost sm" onClick={closeReplay}>
            <ArrowLeft className="ic-sm" aria-hidden="true" />
            {t({ id: 'trace.replay.back', defaultMessage: 'Back to timeline' })}
          </button>
        )}
        {(tab === 'diagnose' || (lanesShown && !replaying)) && windowText && (
          <span className="trb-win">{windowText}</span>
        )}
        <div className="tb-end">
          {tab === 'runs' && (
            <RadioGroup<RunsView>
              className="tb-seg"
              aria-label={t({ id: 'trace.bar.view', defaultMessage: 'Run view' })}
              value={runsView}
              onValueChange={(value) => setRunsView(value)}
            >
              <Radio.Root
                value="now"
                aria-label={t(
                  {
                    id: 'trace.bar.nowCount',
                    defaultMessage:
                      'Now, {count, plural, =0 {no sessions running} one {# session running} other {# sessions running}}',
                  },
                  { count: runningNow },
                )}
              >
                {t({ id: 'trace.bar.now', defaultMessage: 'Now' })}
                <span className="trb-ct" aria-hidden="true">
                  {runningNow}
                </span>
              </Radio.Root>
              <Radio.Root value="history">
                {t({ id: 'trace.bar.history', defaultMessage: 'History' })}
              </Radio.Root>
            </RadioGroup>
          )}
          {periodShown && !periodHeld && (
            <RadioGroup<Period>
              className="tb-seg"
              aria-label={t({ id: 'trace.bar.range', defaultMessage: 'Time range' })}
              value={period}
              onValueChange={(value) => setPeriod(value)}
            >
              {PERIODS.map((p) => (
                <Radio.Root key={p.period} value={p.period}>
                  {p.label}
                </Radio.Root>
              ))}
            </RadioGroup>
          )}
          {lanesShown && !replaying && (
            <RadioGroup<TracePreset | null>
              className="tb-seg"
              aria-label={t({ id: 'trace.window', defaultMessage: 'Time window' })}
              value={day ? null : preset}
              onValueChange={(value) => pickPreset(value!)}
            >
              {PRESETS.map((p) => (
                <Radio.Root key={p.preset} value={p.preset}>
                  {p.label}
                </Radio.Root>
              ))}
            </RadioGroup>
          )}
          {heatShown && (
            <RadioGroup<HeatBy>
              className="tb-seg"
              aria-label={t({ id: 'trace.heatBy.label', defaultMessage: 'Heatmap grouping' })}
              value={heatBy}
              onValueChange={(value) => setHeatBy(value)}
            >
              {HEAT_BYS.map((b) => (
                <Radio.Root key={b.by} value={b.by}>
                  {b.label}
                </Radio.Root>
              ))}
            </RadioGroup>
          )}
          {heatShown && (
            <RadioGroup<HeatDays>
              className="tb-seg"
              aria-label={t({ id: 'trace.heatRange.label', defaultMessage: 'Time range' })}
              value={heatDays}
              onValueChange={(value) => setHeatDays(value)}
            >
              {HEAT_RANGES.map((days) => (
                <Radio.Root key={days} value={days}>
                  {t(
                    {
                      id: 'trace.heatRange.days',
                      defaultMessage: '{days, plural, one {# day} other {# days}}',
                    },
                    { days: Number(days) },
                  )}
                </Radio.Root>
              ))}
            </RadioGroup>
          )}
          {lanesShown && !replaying && eventKinds.length > 0 && (
            <Menu.Root>
              <Menu.Trigger className="btn ghost sm">
                <ListFilter className="ic-sm" aria-hidden="true" />
                {t({ id: 'trace.events.kinds', defaultMessage: 'Event types' })}
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Positioner side="bottom" align="end" sideOffset={4} style={{ zIndex: 40 }}>
                  <Menu.Popup className="wmenu pjm pop trc-km">
                    {eventKinds.map((kind) => (
                      <Menu.CheckboxItem
                        key={kind}
                        checked={!hidden.has(kind)}
                        onCheckedChange={() => toggleKind(kind)}
                      >
                        <span className="pjm-ck">
                          <Menu.CheckboxItemIndicator>
                            <Check className="ic-sm" aria-hidden="true" />
                          </Menu.CheckboxItemIndicator>
                        </span>
                        {KIND_TEXT[kind]}
                      </Menu.CheckboxItem>
                    ))}
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            </Menu.Root>
          )}
          {tab === 'timeline' && !replaying && (
            <RadioGroup<Mode>
              className="tb-seg"
              aria-label={t({ id: 'trace.view', defaultMessage: 'View' })}
              value={mode}
              onValueChange={(value) => setMode(value)}
            >
              {MODES.map((m) => (
                <Radio.Root key={m.mode} value={m.mode}>
                  {m.label}
                </Radio.Root>
              ))}
            </RadioGroup>
          )}
          {lanesShown && !replaying && (
            <ReplayModeControl mode={replayMode} onMode={setReplayMode} />
          )}
          {lanesShown && <ReplaySpeedControl speed={speed} onSpeed={setSpeed} />}
          {recapButton}
          {tab === 'diagnose' && projectId && shownTrace?.diagnostics && (
            <AnalyzeMenu
              projectId={projectId}
              diagnostics={shownTrace.diagnostics}
              runtimes={shownTrace.reflection_runtimes ?? []}
              windowText={windowText}
              stale={!!trace.stale}
            />
          )}
        </div>
      </TopBar>
      {tab === 'runs' ? (
        <Tabs.Panel value={tab}>
          <RunsView
            projectId={projectId}
            sessions={listed}
            view={runsView}
            range={{ from: bounds.from, to: bounds.to }}
            sessionId={runsSession}
            slowMs={shownTrace?.diagnostics?.slow_tool_ms}
            onShowInTimeline={showOnDay}
          />
        </Tabs.Panel>
      ) : lanesShown && replaying && projectId ? (
        <Tabs.Panel className="rpb-session" value={tab}>
          <StepReplay key={replaying} sessionId={replaying} projectId={projectId} speed={speed} />
        </Tabs.Panel>
      ) : (
        <main className="trc" ref={measure}>
          {(lanesShown || tab === 'diagnose') &&
            shownTrace &&
            (trace.error || !traceReading || traceSlow) && (
              <ReadStatus
                label={t({ id: 'trace.read.label', defaultMessage: 'Trace' })}
                {...trace}
                stale={trace.stale || !trace.data}
                readAt={trace.readAt ?? kept?.readAt}
              />
            )}
          {tab !== 'activity' && heat.data && (heat.error || !heatReading || heatSlow) && (
            <ReadStatus
              label={
                heatShown
                  ? t({ id: 'trace.mode.heatmap', defaultMessage: 'Heatmap' })
                  : t({ id: 'trace.read.commits', defaultMessage: 'Commit history' })
              }
              {...heat}
              inner={!heatShown}
            />
          )}
          {lanesShown && !heat.data && heat.error && (
            <ReadStatus
              label={t({ id: 'trace.read.commits', defaultMessage: 'Commit history' })}
              {...heat}
            />
          )}
          {lanesShown && (timeline.error || (shownLine && (!lineReading || lineSlow))) && (
            <ReadStatus
              label={t({ id: 'trace.read.states', defaultMessage: 'Session states' })}
              {...timeline}
              inner
            />
          )}
          {indexing && (
            <div
              className="trc-idx"
              role="progressbar"
              aria-label={t({ id: 'trace.indexing', defaultMessage: 'Indexing progress' })}
              aria-valuemin={0}
              aria-valuemax={indexing.total_files}
              aria-valuenow={indexing.done_files}
            >
              <i style={{ transform: `scaleX(${indexing.done_files / indexing.total_files})` }} />
            </div>
          )}
          {data && lineSettled && (
            <div className="trc-kpis">
              {kpi(
                t({ id: 'trace.stat.duration', defaultMessage: 'Duration' }),
                durationText(asOf ? asOf.activeMs : data.stats.active_ms),
              )}
              {asOf
                ? kpi(
                    t({ id: 'trace.stat.running', defaultMessage: 'Running' }),
                    String(asOf.running),
                  )
                : kpi(
                    t({ id: 'trace.stat.sessions', defaultMessage: 'Sessions' }),
                    String(data.stats.sessions),
                  )}
              {kpi(
                t({ id: 'trace.stat.calls', defaultMessage: 'Calls' }),
                String(asOf ? asOf.calls : data.stats.llm + data.stats.tool),
              )}
              {(gateFailures !== null || !history.error) &&
                kpi(
                  t({ id: 'trace.stat.gateFailures', defaultMessage: 'Gate failures' }),
                  gateFailures === null ? null : String(gateFailures),
                  gateFailures ? 'bad' : undefined,
                )}
              {waited !== null &&
                kpi(
                  t({ id: 'trace.stat.waited', defaultMessage: 'Time waiting on you' }),
                  durationText(waited),
                  'wait',
                )}
              {asOf
                ? tokensKpi(asOf.tokens, asOf.unreported)
                : tokensKpi(
                    data.stats.tokens.input + data.stats.tokens.output,
                    data.stats.turns_without_usage ?? 0,
                  )}
              <button
                type="button"
                className="trc-kpi"
                aria-label={t(
                  { id: 'trace.stat.errorCount', defaultMessage: 'Errors {count}' },
                  { count: asOf ? asOf.errors : data.stats.error },
                )}
                disabled={!error}
                onClick={showError}
              >
                <span aria-hidden="true">
                  {t({ id: 'trace.stat.errors', defaultMessage: 'Errors' })}
                </span>
                <b aria-hidden="true">{asOf ? asOf.errors : data.stats.error}</b>
              </button>
              {(commits !== null || !heat.error) &&
                kpi(
                  t({ id: 'trace.stat.commits', defaultMessage: 'Commits' }),
                  commits === null ? null : String(commits),
                )}
            </div>
          )}
          <Tabs.Panel className="trc-body" value={tab}>
            {tab === 'diagnose' ? (
              shownTrace?.diagnostics && projectId ? (
                <RuntimePanel
                  key={projectId}
                  overview={<TraceTimeChart query={time} titleOf={titleOf} />}
                  diagnostics={shownTrace.diagnostics}
                  reviews={shownTrace.runtime_reviews ?? []}
                  stale={!!trace.stale}
                  titleOf={titleOf}
                  onEvidence={showFinding}
                  onAllTime={period === 'all' ? undefined : () => setPeriod('all')}
                />
              ) : trace.error ? (
                <Failure error={trace.error} onRetry={trace.reload} />
              ) : shownTrace ? (
                <Empty
                  text={t({
                    id: 'trace.runtime.unavailable',
                    defaultMessage: 'Runtime diagnostics unavailable.',
                  })}
                />
              ) : (
                <Skeleton />
              )
            ) : tab === 'activity' ? (
              <ActivityList
                rows={events}
                error={history.error}
                onRetry={history.reload}
                titleOf={titleOf}
                now={now}
                onOpen={(id) => useShell.getState().openSession(id)}
              />
            ) : (
              <>
                <div className="trc-main" ref={main} tabIndex={-1}>
                  {heatShown ? (
                    heat.data ? (
                      heatBy === 'hour' ? (
                        <HourHeatmap heatmap={heat.data} onOpenHour={openHour} />
                      ) : (
                        <Heatmap
                          heatmap={heat.data}
                          picked={picked?.key ?? null}
                          onPick={setPicked}
                          onOpenDay={openDay}
                        />
                      )
                    ) : heat.error ? (
                      <Failure error={heat.error} onRetry={heat.reload} />
                    ) : (
                      <Skeleton />
                    )
                  ) : shownTrace && lineSettled ? (
                    <Lanes
                      trace={shownTrace}
                      sessions={sessionsById}
                      states={intervals}
                      times={laneTimes}
                      bucketMs={bounds.bucketMs}
                      label={day ? dayName(day) : presetText(readPreset)}
                      empty={
                        day
                          ? t(
                              {
                                id: 'trace.lanes.emptyDay',
                                defaultMessage: 'No sessions on {day}',
                              },
                              { day: dayName(day) },
                            )
                          : t(
                              {
                                id: 'trace.lanes.emptyRecent',
                                defaultMessage: 'No sessions in the last {window}',
                              },
                              { window: presetText(readPreset) },
                            )
                      }
                      indexing={!!indexing}
                      speed={speed}
                      mode={replayMode}
                      onReplayAt={setReplayAt}
                      at={replayAt}
                      subagents={collab.data?.subagents ?? NO_SUBAGENTS}
                      calls={pickedTrace.data?.spans ?? null}
                      titleOf={titleOf}
                      onReplay={replayFrom}
                      range={range}
                      onRange={setRange}
                      open={open}
                      onToggle={toggle}
                      expanded={steps && `${steps.lane}/${steps.turn}`}
                      steps={shownSteps}
                      onSteps={toggleSteps}
                      focus={focus}
                      picked={picked?.key ?? null}
                      onPick={setPicked}
                      pending={pending}
                      host={main}
                      adopting={adopting}
                      onAdopt={adopt}
                      events={tableEvents}
                      now={now}
                    />
                  ) : trace.error ? (
                    <Failure error={trace.error} onRetry={trace.reload} />
                  ) : (
                    <Skeleton />
                  )}
                  {lanesShown && adoptFailure && (
                    <Failure
                      error={adoptFailure.text}
                      onRetry={() => void adopt(adoptFailure.lane)}
                    />
                  )}
                  {lanesShown &&
                    steps &&
                    (turnSteps.data ? (
                      <ReadStatus
                        label={t({ id: 'trace.read.turn', defaultMessage: 'Turn trace' })}
                        {...turnSteps}
                        inner
                      />
                    ) : (
                      turnSteps.error && (
                        <Failure error={turnSteps.error} onRetry={turnSteps.reload} />
                      )
                    ))}
                  {lanesShown && shownTrace && lineSettled && (
                    <EventTable
                      rows={shownEvents}
                      current={replayAt === null ? null : (shownEvents?.[0]?.id ?? null)}
                      error={history.error}
                      onRetry={history.reload}
                      titleOf={titleOf}
                      to={Date.parse(shownTrace.to)}
                      shown={shownEvent}
                      onShow={showEvent}
                      history={history.events}
                      lanes={shownTrace.lanes}
                      now={now}
                    />
                  )}
                </div>
                {picked && (
                  <Analysis
                    key={picked.key}
                    projectId={projectId}
                    lane={picked}
                    over={size.w < SIDE_MIN_PX}
                    now={now}
                    panel={panel}
                    onClose={closeAnalysis}
                    onTimeEvidence={showSessionTimeEvidence}
                  />
                )}
              </>
            )}
          </Tabs.Panel>
        </main>
      )}
      {recapPanel}
    </Tabs.Root>
  );
}
