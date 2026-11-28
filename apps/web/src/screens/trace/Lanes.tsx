import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { ChevronRight, Play } from 'lucide-react';
import { SessionStateIcon, sessionStateLabel } from '../../components/SessionStateIcon';
import type { ProjectTrace, WorkbenchSession } from '@pantheon/protocol';
import type { StateInterval } from '../../data/trace';
import { t } from '../../i18n';
import { listText } from '../../lib/list-text';
import { BREAK_SHARE } from '../../lib/time-axis';
import { Empty, useSize } from '../../components/ChartParts';
import { dayText, durationText } from '../../lib/time-text';
import { runtimeName } from '../../components/RuntimeGlyph';
import { eventText, eventTone } from './ActivityList';
import {
  MIN_VIEW_MS,
  panWindow,
  ROW_HEIGHT,
  subagentName,
  stripBars,
  traceAxis,
  traceRows,
  turnSpan,
  turnWindow,
  visibleWindow,
  windowLanes,
  zoomWindow,
  type TraceEvent,
  type ReplayMode,
  type ReplaySpeed,
  type TraceRow,
  type TraceSpan,
  type TraceSteps,
  type TraceSubagent,
  type TraceTurn,
  type TraceWindow,
  untitledText,
  type Lane,
  type Picked,
} from './model';
import { ReplayBar, replayMarks, useTraceReplay, type ReplayMark, type ReplayTick } from './Replay';
import { eventClock, LaneLegend, LaneOverlay } from './LaneOverlay';

/** Tallest activity bar, px. */
const STRIP_HEIGHT = 40;
/** Pointer travel, px, below which a press on the strip selects nothing. */
const DRAG_MIN_PX = 3;
// Labels are getters, so each is read in the language loaded by then.
const STATUS_TEXT: Record<TraceTurn['status'], string> = {
  get ok() {
    return t({ id: 'trace.turnStatus.ok', defaultMessage: 'Done' });
  },
  get error() {
    return t({ id: 'trace.turnStatus.error', defaultMessage: 'Error' });
  },
  get running() {
    return t({ id: 'trace.turnStatus.running', defaultMessage: 'Running' });
  },
  get unknown() {
    return t({ id: 'trace.turnStatus.unknown', defaultMessage: 'Unknown' });
  },
};
type StepKind = Exclude<TraceSpan['kind'], 'turn'>;
const STEP_TEXT = {
  get llm() {
    return t({ id: 'trace.step.llm', defaultMessage: 'Model' });
  },
  get compact() {
    return t({ id: 'trace.step.compact', defaultMessage: 'Compaction' });
  },
} as const;
/** Step kinds by the segment colour they borrow. */
const STEP_COLOR: Record<StepKind, string> = {
  llm: 'llm',
  tool: 'tool',
  subagent: 'subagent',
  compact: 'wait',
};
/** What a lane draws a session state as; a terminal state takes no time and draws nothing. */
type LaneState = 'run' | 'wait' | 'review' | 'merge' | 'idle' | 'queue';
const LANE_STATE: Record<StateInterval['state'], LaneState | null> = {
  starting: 'run',
  running: 'run',
  waiting: 'wait',
  ready: 'review',
  merging: 'merge',
  merged: 'merge',
  idle: 'idle',
  queued: 'queue',
  discarded: null,
  failed: null,
};
const LANE_STATE_TEXT: Record<LaneState, string> = {
  get run() {
    return t({ id: 'trace.laneState.run', defaultMessage: 'Working' });
  },
  get wait() {
    return t({ id: 'trace.laneState.wait', defaultMessage: 'Waiting on you' });
  },
  get review() {
    return t({ id: 'trace.laneState.review', defaultMessage: 'Ready for review' });
  },
  get merge() {
    return t({ id: 'trace.laneState.merge', defaultMessage: 'Merging' });
  },
  get idle() {
    return t({ id: 'trace.laneState.idle', defaultMessage: 'Idle' });
  },
  get queue() {
    return t({ id: 'trace.laneState.queue', defaultMessage: 'Queued' });
  },
};
type SegmentKind = TraceTurn['segments'][number]['kind'];
/** What a session row's now column calls the turn segment under the playhead. */
const DOING_TEXT: Record<SegmentKind, string> = {
  get llm() {
    return STEP_TEXT.llm;
  },
  get tool() {
    return t({ id: 'trace.now.tool', defaultMessage: 'Tool' });
  },
  get subagent() {
    return t({ id: 'trace.now.subagent', defaultMessage: 'Subagent' });
  },
  get wait() {
    return LANE_STATE_TEXT.wait;
  },
  get error() {
    return STATUS_TEXT.error;
  },
};
/** Sessions whose title the lanes grey out. */
const ENDED: readonly WorkbenchSession['state'][] = ['done', 'merged', 'discarded'];
/** Moments the lanes' head names, from the view's start to its end. */
const TICKS = 6;
const SHARES = Array.from({ length: TICKS }, (_, i) => i / (TICKS - 1));

/** The head's moments to the minute, or to the second when two neighbours share a minute; a repeat stays blank. */
function tickTexts(times: readonly number[], end: number): string[] {
  const minutes = times.map((time) => dayText(time, end, { time: true }));
  const texts = minutes.some((text, i) => text === minutes[i - 1])
    ? times.map((time) => eventClock(time, end))
    : minutes;
  return texts.map((text, i) => (text === texts[i - 1] ? '' : text));
}
/** Wheel deltaY beyond this zooms no faster. */
const WHEEL_MAX = 100;
const ZOOM_RATE = 0.01;

const pct = (share: number) => `${share * 100}%`;
/** A bar's place on the axis, with its ends' shares for the replay to grow it by. */
const barStyle = (x: number, to: number) =>
  ({ left: pct(x), width: pct(Math.max(0, to - x)), '--seg-s': x, '--seg-e': to }) as CSSProperties;

type Axis = ReturnType<typeof traceAxis>;

/** The activity strip over the fetched window and one lane per session under it. */
export function Lanes({
  trace,
  sessions,
  states,
  times,
  bucketMs,
  label,
  empty,
  indexing,
  speed,
  mode,
  onReplayAt,
  at,
  subagents,
  calls,
  titleOf,
  onReplay,
  range,
  onRange,
  open,
  onToggle,
  expanded,
  steps,
  onSteps,
  focus,
  picked,
  onPick,
  pending,
  host,
  adopting,
  onAdopt,
  events,
  now,
}: {
  trace: ProjectTrace;
  /** Listed Pantheon sessions by id. */
  sessions: ReadonlyMap<string, WorkbenchSession>;
  /** Pantheon sessions' state intervals by session id; null when they could not be read. */
  states: ReadonlyMap<string, StateInterval[]> | null;
  /** Each lane's wall-clock time by lane key. */
  times: ReadonlyMap<string, number>;
  bucketMs: number;
  /** The fetched window in words. */
  label: string;
  empty: string;
  indexing: boolean;
  speed: ReplaySpeed;
  mode: ReplayMode;
  /** Hears the time the page's numbers show while the replay bar plays; null at now. */
  onReplayAt: (time: number | null) => void;
  /** The time the page's numbers show; null at now. */
  at: number | null;
  /** The window's subagents of Pantheon sessions. */
  subagents: readonly TraceSubagent[];
  /** The picked lane's spans; null until read. */
  calls: readonly TraceSpan[] | null;
  titleOf: (sessionId: string) => string;
  /** Opens a session's step replay from its row. */
  onReplay: (key: string) => void;
  range: TraceWindow | null;
  onRange: (range: TraceWindow | null) => void;
  open: ReadonlySet<string>;
  onToggle: (key: string) => void;
  /** Key of the turn row whose steps are open. */
  expanded: string | null;
  steps: TraceSteps | null;
  onSteps: (lane: string, turn: string) => void;
  focus: string | null;
  picked: string | null;
  onPick: (lane: Picked) => void;
  /** Key of the row to scroll to once it is laid out. */
  pending: RefObject<string | null>;
  /** Takes the wheel that zooms and pans the strip and the lanes. */
  host: RefObject<HTMLDivElement | null>;
  /** Key of the external session being taken over. */
  adopting: string | null;
  onAdopt: (lane: Lane) => void;
  /** The window's events the table shows; null until read. */
  events: readonly TraceEvent[] | null;
  now: number;
}) {
  const full = useMemo(
    () => ({ from: Date.parse(trace.from), to: Date.parse(trace.to) }),
    [trace.from, trace.to],
  );
  const view = range ?? full;
  const shown = useMemo(() => windowLanes(trace, view), [trace, view]);
  const axis = useMemo(() => traceAxis(shown, view), [shown, view]);
  const rows = useMemo(
    () => traceRows(shown, open, steps, subagents),
    [shown, open, steps, subagents],
  );
  const moment = at ?? full.to;

  // React's wheel listener is passive, so it cannot keep the page from scrolling.
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      // The replay layer spans the track column even when the view holds no rows.
      const track = el.querySelector('.trc-phc')?.getBoundingClientRect();
      if (!track) return;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const strip = e.target instanceof Element ? e.target.closest('.trc-strip') : null;
        const share = (box: DOMRect) =>
          Math.min(1, Math.max(0, (e.clientX - box.left) / Math.max(1, box.width)));
        const at = strip
          ? full.from + share(strip.getBoundingClientRect()) * (full.to - full.from)
          : axis.time(share(track));
        const delta = Math.min(WHEEL_MAX, Math.max(-WHEEL_MAX, e.deltaY));
        onRange(zoomWindow(view, full, at, Math.exp(delta * ZOOM_RATE), trace));
        return;
      }
      const delta =
        Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.shiftKey ? e.deltaY : null;
      if (delta === null || !range) return;
      e.preventDefault();
      onRange(panWindow(view, full, (delta / Math.max(1, track.width)) * (view.to - view.from)));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [host, trace, axis, view, full, range, onRange]);

  const scroller = useRef<HTMLDivElement | null>(null);
  const [measure, size] = useSize();
  const lanesRef = useCallback(
    (el: HTMLDivElement | null) => {
      scroller.current = el;
      measure(el);
    },
    [measure],
  );
  const [top, setTop] = useState(0);
  const { first, last } = visibleWindow(rows.length, top, size.h);
  const toggleRow = useCallback(
    (row: TraceRow) => {
      if (row.kind === 'turn') {
        const { turn } = row;
        // Opening a turn's steps frames that turn, so its steps are wide enough to read.
        const span = row.key !== expanded && turnSpan(turn, full);
        if (span) {
          onRange(turnWindow(...span, full));
          pending.current = row.key;
        }
        return onSteps(row.lane.lane.key, turn.id);
      }
      if (row.kind === 'more') return onToggle(row.lane.lane.key);
      onToggle(row.key);
      onPick({ key: row.key, title: row.lane.lane.title || untitledText() });
    },
    [expanded, full, onRange, onSteps, onToggle, onPick, pending],
  );

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!pending.current || !el) return;
    const index = rows.findIndex((row) => row.key === pending.current);
    if (index < 0) return;
    pending.current = null;
    el.scrollTop = Math.max(0, index * ROW_HEIGHT - (el.clientHeight - ROW_HEIGHT) / 2);
  }, [rows, pending]);

  return (
    <>
      <Strip
        trace={trace}
        full={full}
        bucketMs={bucketMs}
        label={label}
        range={range}
        onRange={onRange}
      />
      {trace.lanes.length === 0 && !indexing ? (
        <Empty text={empty} />
      ) : (
        <div className="trc-lcard">
          <div className="trc-axis" aria-hidden="true">
            <span>{t({ id: 'trace.lanes.label', defaultMessage: 'Sessions' })}</span>
            <span className="trc-ticks">
              {tickTexts(
                SHARES.map((share) => axis.time(share)),
                view.to,
              ).map((tick, i) => (
                <span key={SHARES[i]} className="trc-tick" style={{ left: pct(SHARES[i]!) }}>
                  {tick}
                </span>
              ))}
            </span>
          </div>
          <div className="trc-gaps">
            <span className="trc-gapc">
              {axis.breaks.map((gap) => (
                <span
                  key={gap.at}
                  className="trc-gap"
                  role="img"
                  aria-label={t(
                    { id: 'trace.gap.label', defaultMessage: 'Idle {duration}' },
                    { duration: durationText(gap.ms) },
                  )}
                  style={{ left: pct(gap.at + BREAK_SHARE / 2) }}
                >
                  {durationText(gap.ms)}
                </span>
              ))}
            </span>
          </div>
          <div
            className="trc-lanes"
            ref={lanesRef}
            onScroll={(e) => setTop(e.currentTarget.scrollTop)}
          >
            {/* Stays over the viewport and takes no room; the rows scroll under it. */}
            <div
              className="trc-ph"
              aria-hidden="true"
              style={{ height: size.h, marginBottom: -size.h }}
            >
              <span className="trc-phc">
                <i className="trc-phl" />
              </span>
            </div>
            <div
              className="trc-rows"
              role="list"
              aria-label={t({ id: 'trace.lanes.label', defaultMessage: 'Sessions' })}
              style={{ height: rows.length * ROW_HEIGHT }}
            >
              {rows.slice(first, last + 1).map((row, i) => {
                const id = row.kind === 'session' ? row.lane.lane.session_id : undefined;
                return (
                  <Row
                    key={row.key}
                    row={row}
                    index={first + i}
                    count={rows.length}
                    axis={axis}
                    view={view}
                    open={row.kind === 'turn' ? row.key === expanded : open.has(row.key)}
                    focused={row.key === focus || (row.kind === 'session' && row.key === picked)}
                    session={id === undefined ? undefined : sessions.get(id)}
                    states={id === undefined ? undefined : states?.get(id)}
                    time={row.kind === 'session' ? times.get(row.key) : undefined}
                    at={moment}
                    calls={row.kind === 'session' && row.key === picked ? calls : undefined}
                    adopting={adopting}
                    onAdopt={onAdopt}
                    onReplay={onReplay}
                    onToggle={toggleRow}
                  />
                );
              })}
            </div>
            <LaneOverlay
              rows={rows.slice(first, last + 1)}
              first={first}
              count={rows.length}
              axis={axis}
              view={view}
              events={events}
              now={now}
            />
          </div>
          {states && <LaneLegend />}
        </div>
      )}
      <Replayer
        trace={shown}
        picked={picked}
        axis={axis}
        view={view}
        full={full}
        host={host}
        speed={speed}
        mode={mode}
        bucketMs={bucketMs}
        events={events}
        titleOf={titleOf}
        onMoment={onReplayAt}
      />
    </>
  );
}

const NO_MARKS: ReplayMark[] = [];

/**
 * The replay bar over the view's activity, with the table's events in the view as ticks; its steps
 * are those events and the picked session's turns, else every turn in the view. Without events in
 * the view the picked session's turns are marked instead.
 */
function Replayer({
  trace,
  picked,
  axis,
  view,
  full,
  host,
  speed,
  mode,
  bucketMs,
  events,
  titleOf,
  onMoment,
}: {
  trace: ProjectTrace;
  picked: string | null;
  axis: Axis;
  view: TraceWindow;
  full: TraceWindow;
  host: RefObject<HTMLDivElement | null>;
  speed: ReplaySpeed;
  mode: ReplayMode;
  bucketMs: number;
  events: readonly TraceEvent[] | null;
  titleOf: (sessionId: string) => string;
  onMoment: (time: number | null) => void;
}) {
  const { marks, ofLane } = useMemo(() => replayMarks(trace, view, picked), [trace, view, picked]);
  const ticks = useMemo(
    () =>
      (events ?? [])
        .filter((e) => e.at >= view.from && e.at <= view.to)
        .sort((a, b) => a.at - b.at)
        .map((e): ReplayTick => ({
          id: e.id,
          at: e.at,
          tone: eventTone(e),
          label: listText(eventClock(e.at, full.to), titleOf(e.sessionId), eventText(e)),
        })),
    [events, view, full.to, titleOf],
  );
  const steps = useMemo(
    () => [...new Set([...ticks, ...marks].map((step) => step.at))].sort((a, b) => a - b),
    [ticks, marks],
  );
  const replay = useTraceReplay(axis, view, full, host, speed, steps, { mode, onMoment });
  const density = useMemo(() => ({ buckets: trace.buckets, bucketMs }), [trace.buckets, bucketMs]);
  return (
    <ReplayBar
      replay={replay}
      axis={axis}
      view={view}
      full={full}
      marks={ofLane && ticks.length === 0 ? marks : NO_MARKS}
      density={density}
      ticks={ticks}
    />
  );
}

const Row = memo(function Row({
  row,
  index,
  count,
  axis,
  view,
  open,
  focused,
  session,
  states,
  time,
  at,
  calls,
  onToggle,
  adopting,
  onAdopt,
  onReplay,
}: {
  row: TraceRow;
  index: number;
  count: number;
  axis: Axis;
  view: TraceWindow;
  open: boolean;
  focused: boolean;
  /** The listed Pantheon session of a session row. */
  session?: WorkbenchSession;
  /** The state intervals of a session row's Pantheon session. */
  states?: readonly StateInterval[];
  /** A session row's wall-clock time. */
  time?: number;
  /** The time the now column shows. */
  at: number;
  /** The picked session row's spans, whose call at that time its now column names. */
  calls?: readonly TraceSpan[] | null;
  onToggle: (row: TraceRow) => void;
  adopting: string | null;
  onAdopt: (lane: Lane) => void;
  onReplay: (key: string) => void;
}) {
  // Under replay the row shows once the playhead reaches first, its first activity.
  const placed = (first: number | null) =>
    ({
      top: index * ROW_HEIGHT,
      height: ROW_HEIGHT,
      ...(first !== null && { '--row-s': axis.position(Math.max(first, view.from)) }),
    }) as CSSProperties;
  const lane = row.lane.lane;
  if (row.kind === 'session') {
    const kind =
      lane.source === 'external'
        ? t({ id: 'trace.row.external', defaultMessage: 'External session' })
        : t({ id: 'trace.row.pantheon', defaultMessage: 'Pantheon session' });
    const shown = states?.length ? states : undefined;
    const stateTimes = new Map<LaneState, number>();
    for (const s of shown ?? []) {
      const kind = LANE_STATE[s.state];
      const ms = Math.min(s.to ?? view.to, view.to) - Math.max(s.from, view.from);
      if (kind && ms > 0) stateTimes.set(kind, (stateTimes.get(kind) ?? 0) + ms);
    }
    const first = Math.min(
      ...row.lane.turns.flatMap((turn) => (turn.start === null ? [] : [turn.start])),
      ...(shown ?? []).flatMap((s) => (LANE_STATE[s.state] ? [s.from] : [])),
    );
    const call = calls ? callAt(calls, at) : null;
    const doing = call ? null : segmentAt(row.lane.turns, at);
    return (
      <div
        className="trc-row"
        role="listitem"
        aria-posinset={index + 1}
        aria-setsize={count}
        data-sel={focused || undefined}
        style={placed(Number.isFinite(first) ? first : null)}
      >
        <button
          type="button"
          className="trc-head"
          aria-expanded={open}
          aria-label={listText(
            t(
              {
                id: 'trace.row.session',
                defaultMessage:
                  '{title}, {runtime}, {kind}, {turns, plural, one {# turn} other {# turns}}{errors, plural, =0 {} one {, # error} other {, # errors}}',
              },
              {
                title: lane.title || untitledText(),
                runtime: runtimeName(lane.runtime),
                kind,
                turns: row.stats.turns,
                errors: row.stats.error,
              },
            ),
            session && sessionStateLabel(session),
            time !== undefined && durationText(time),
            ...(Object.keys(LANE_STATE_TEXT) as LaneState[]).flatMap((state) => {
              const ms = stateTimes.get(state);
              return ms === undefined
                ? []
                : [
                    t(
                      { id: 'trace.laneState.time', defaultMessage: '{state} {duration}' },
                      { state: LANE_STATE_TEXT[state], duration: durationText(ms) },
                    ),
                  ];
            }),
          )}
          onClick={() => onToggle(row)}
        >
          <span className="trc-name">
            <ChevronRight className="trc-chev" aria-hidden="true" />
            {session ? (
              <SessionStateIcon session={session} place="list" />
            ) : (
              <i className="trc-rt" data-rt={lane.runtime} data-src={lane.source} />
            )}
            <span
              className="trc-title"
              data-ended={(session && ENDED.includes(session.state)) || undefined}
            >
              {lane.title || untitledText()}
            </span>
            {time !== undefined && <span className="trc-dur">{durationText(time)}</span>}
          </span>
          <Track turns={row.lane.turns} states={shown} axis={axis} view={view} />
        </button>
        <span className="trc-now" data-kind={doing ?? undefined}>
          {call ? (
            <code className="trc-call">
              {call.input_summary ? `${call.name} ${call.input_summary}` : call.name}
            </code>
          ) : (
            doing && DOING_TEXT[doing]
          )}
        </span>
        <span className="trc-acts">
          <button
            type="button"
            className="ib trc-replay"
            aria-label={t({ id: 'trace.row.replay', defaultMessage: 'Replay' })}
            onClick={() => onReplay(row.key)}
          >
            <Play aria-hidden="true" />
          </button>
          {lane.source === 'external' && (
            <button
              type="button"
              className="btn trc-adopt"
              disabled={adopting !== null}
              aria-disabled={adopting !== null || undefined}
              onClick={() => onAdopt(lane)}
            >
              {t({ id: 'trace.row.adopt', defaultMessage: 'Continue in Pantheon' })}
            </button>
          )}
        </span>
      </div>
    );
  }
  if (row.kind === 'step') {
    const { span, depth } = row;
    const text = span.kind === 'llm' || span.kind === 'compact' ? STEP_TEXT[span.kind] : span.name;
    // Only a running step grows with the clock; any other without an end has no length to draw.
    const end = span.end ?? (span.status === 'running' ? view.to : null);
    const bar =
      span.start === null || end === null || end < view.from || span.start > view.to
        ? null
        : {
            x: axis.position(Math.max(span.start, view.from)),
            to: axis.position(Math.min(end, view.to)),
            label: t(
              { id: 'trace.step.bar', defaultMessage: '{name} {when}, {duration}, {status}' },
              {
                name: text,
                when: dayText(span.start, view.to, { time: true }),
                duration: durationText(end - span.start),
                status: STATUS_TEXT[span.status],
              },
            ),
          };
    return (
      <div
        className="trc-row"
        role="listitem"
        aria-posinset={index + 1}
        aria-setsize={count}
        data-sel={focused || undefined}
        style={placed(span.start)}
      >
        <div className="trc-line">
          <span className="trc-sn" data-depth={depth} aria-hidden={bar ? true : undefined}>
            {text}
          </span>
          <span className="trc-track">
            {axis.breaks.map((gap) => (
              <i
                key={gap.at}
                className="trc-brk"
                style={{ left: pct(gap.at), width: pct(BREAK_SHARE) }}
              />
            ))}
            {bar && (
              <i
                className="trc-seg trc-step"
                data-kind={span.status === 'error' ? 'error' : STEP_COLOR[span.kind as StepKind]}
                data-live={span.status === 'running' || undefined}
                role="img"
                aria-label={bar.label}
                style={barStyle(bar.x, bar.to)}
              />
            )}
          </span>
        </div>
      </div>
    );
  }
  if (row.kind === 'more') {
    const label = t(
      {
        id: 'trace.row.moreSubagents',
        defaultMessage: '{count, plural, one {# more subagent} other {# more subagents}}',
      },
      { count: row.agents.length },
    );
    return (
      <div
        className="trc-row"
        role="listitem"
        aria-posinset={index + 1}
        aria-setsize={count}
        style={placed(row.agents[0]!.start)}
      >
        <button
          type="button"
          className="trc-head"
          aria-expanded={false}
          aria-label={label}
          onClick={() => onToggle(row)}
        >
          <span className="trc-sa" aria-hidden="true">
            {t(
              { id: 'trace.row.moreCount', defaultMessage: '+{count}' },
              { count: row.agents.length },
            )}
          </span>
        </button>
      </div>
    );
  }
  if (row.kind === 'subagent') {
    const { agent } = row;
    const running = agent.status === 'running';
    const end = running ? view.to : agent.start + (agent.duration_ms ?? 0);
    const bar =
      end < view.from || agent.start > view.to
        ? null
        : {
            x: axis.position(Math.max(agent.start, view.from)),
            to: axis.position(Math.min(end, view.to)),
          };
    const busy = agent.start <= at && (running || at <= end);
    return (
      <div
        className="trc-row"
        role="listitem"
        aria-posinset={index + 1}
        aria-setsize={count}
        data-sel={focused || undefined}
        style={placed(agent.start)}
      >
        <div className="trc-line">
          <span className="trc-sa" aria-hidden={bar ? true : undefined}>
            <i className="trc-st" data-status={agent.status} />
            <span>{subagentName(agent.name)}</span>
          </span>
          <span className="trc-track">
            {axis.breaks.map((gap) => (
              <i
                key={gap.at}
                className="trc-brk"
                style={{ left: pct(gap.at), width: pct(BREAK_SHARE) }}
              />
            ))}
            {bar && (
              <>
                <i
                  className="trc-fork"
                  aria-hidden="true"
                  style={{ left: pct(bar.x), height: row.below * ROW_HEIGHT }}
                />
                <i
                  className="trc-seg"
                  data-kind="subagent"
                  data-live={running || undefined}
                  role="img"
                  aria-label={t(
                    { id: 'trace.step.bar', defaultMessage: '{name} {when}, {duration}, {status}' },
                    {
                      name: subagentName(agent.name),
                      when: dayText(agent.start, view.to, { time: true }),
                      duration: durationText(end - agent.start),
                      status: STATUS_TEXT[agent.status],
                    },
                  )}
                  style={barStyle(bar.x, bar.to)}
                />
              </>
            )}
          </span>
        </div>
        <span className="trc-now" data-kind={busy ? 'subagent' : undefined}>
          {busy && subagentName(agent.name)}
        </span>
      </div>
    );
  }
  const { turn } = row;
  const start =
    turn.start === null
      ? t({ id: 'trace.turn.unknownStart', defaultMessage: 'Unknown' })
      : dayText(turn.start, view.to, { time: true });
  const end = turn.end ?? (turn.status === 'running' ? view.to : null);
  const length = turn.start === null || end === null ? null : durationText(end - turn.start);
  return (
    <div
      className="trc-row"
      role="listitem"
      aria-posinset={index + 1}
      aria-setsize={count}
      data-sel={focused || undefined}
      style={placed(turn.start)}
    >
      <button
        type="button"
        className="trc-head"
        aria-expanded={open}
        aria-label={
          length === null
            ? t(
                { id: 'trace.row.turn', defaultMessage: '{title} turn {start}, {status}' },
                { title: lane.title || untitledText(), start, status: STATUS_TEXT[turn.status] },
              )
            : t(
                {
                  id: 'trace.row.turnLasting',
                  defaultMessage: '{title} turn {start}, {duration}, {status}',
                },
                {
                  title: lane.title || untitledText(),
                  start,
                  duration: length,
                  status: STATUS_TEXT[turn.status],
                },
              )
        }
        onClick={() => onToggle(row)}
      >
        <span className="trc-tn">
          <ChevronRight className="trc-chev" aria-hidden="true" />
          <span>{start}</span>
          {turn.status !== 'ok' && (
            <i className="trc-st" data-status={turn.status} aria-hidden="true" />
          )}
        </span>
        <Track turns={[turn]} axis={axis} view={view} />
      </button>
    </div>
  );
});

/**
 * The session's states on the shared axis when they are known, else the turns' bars colored by
 * segment, over the axis's break marks.
 */
function Track({
  turns,
  states,
  axis,
  view,
}: {
  turns: readonly TraceTurn[];
  states?: readonly StateInterval[];
  axis: Axis;
  view: TraceWindow;
}) {
  const place = (from: number, to: number) => barStyle(axis.position(from), axis.position(to));
  return (
    <span className="trc-track" aria-hidden="true">
      {axis.breaks.map((gap) => (
        <i
          key={gap.at}
          className="trc-brk"
          style={{ left: pct(gap.at), width: pct(BREAK_SHARE) }}
        />
      ))}
      {states?.map((s, i) => {
        const kind = LANE_STATE[s.state];
        const from = Math.max(s.from, view.from);
        const to = Math.min(s.to ?? view.to, view.to);
        return kind && to > from ? (
          <i
            key={i}
            className="trc-seg"
            data-state={kind}
            data-live={(kind === 'run' && s.to === null) || undefined}
            style={place(from, to)}
          />
        ) : null;
      })}
      {!states &&
        turns.map((turn) => {
          const span = turnSpan(turn, view);
          if (!span) return null;
          return (
            <span key={turn.id}>
              <i className="trc-turn" style={place(...span)} />
              {turn.segments.map((seg, i) => {
                const from = Math.max(seg.from, view.from);
                const to = Math.min(seg.to, view.to);
                const live = turn.status === 'running' && i === turn.segments.length - 1;
                return to > from ? (
                  <i
                    key={i}
                    className="trc-seg"
                    data-kind={seg.kind}
                    data-live={live || undefined}
                    style={place(from, to)}
                  />
                ) : null;
              })}
            </span>
          );
        })}
    </span>
  );
}

/** The kind of the turn segment covering at; a running turn's last segment runs on to now. */
function segmentAt(turns: readonly TraceTurn[], at: number): SegmentKind | null {
  let found: SegmentKind | null = null;
  for (const turn of turns)
    turn.segments.forEach((seg, i) => {
      const end = turn.status === 'running' && i === turn.segments.length - 1 ? Infinity : seg.to;
      if (seg.from <= at && at <= end) found = seg.kind;
    });
  return found;
}

/** The model or tool call covering at that started last; a running call runs on to now. */
function callAt(spans: readonly TraceSpan[], at: number): TraceSpan | null {
  let found: TraceSpan | null = null;
  for (const span of spans) {
    if ((span.kind !== 'llm' && span.kind !== 'tool') || span.start === null) continue;
    const end = span.end ?? (span.status === 'running' ? Infinity : span.start);
    if (span.start <= at && at <= end && (!found || span.start >= found.start!)) found = span;
  }
  return found;
}

/** The window's activity by bucket; dragging across it picks the window the lanes show. */
function Strip({
  trace,
  full,
  bucketMs,
  label,
  range,
  onRange,
}: {
  trace: ProjectTrace;
  full: TraceWindow;
  bucketMs: number;
  label: string;
  range: TraceWindow | null;
  onRange: (range: TraceWindow | null) => void;
}) {
  const bars = useMemo(() => stripBars(trace.buckets, STRIP_HEIGHT), [trace.buckets]);
  const [drag, setDrag] = useState<{ x: number; a: number; b: number } | null>(null);
  const span = Math.max(1, full.to - full.from);
  const share = (e: ReactPointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    return Math.min(1, Math.max(0, (e.clientX - box.left) / Math.max(1, box.width)));
  };
  const sel = drag
    ? [Math.min(drag.a, drag.b), Math.max(drag.a, drag.b)]
    : range
      ? [(range.from - full.from) / span, (range.to - full.from) / span]
      : null;
  const [from, to] = range ? [range.from, range.to] : [full.from, full.to];
  const edgeKey =
    (edge: 'from' | 'to', value: number) => (e: ReactKeyboardEvent<HTMLSpanElement>) => {
      const moves: Partial<Record<string, number>> = {
        ArrowLeft: value - bucketMs,
        ArrowDown: value - bucketMs,
        ArrowRight: value + bucketMs,
        ArrowUp: value + bucketMs,
        Home: full.from,
        End: full.to,
      };
      const at = moves[e.key];
      if (at === undefined) return;
      e.preventDefault();
      const next =
        edge === 'from'
          ? { from: Math.max(full.from, Math.min(at, to - MIN_VIEW_MS)), to }
          : { from, to: Math.min(full.to, Math.max(at, from + MIN_VIEW_MS)) };
      onRange(next.from <= full.from && next.to >= full.to ? null : next);
    };
  return (
    <div
      className="trc-strip"
      role="group"
      aria-label={
        range
          ? t(
              {
                id: 'trace.strip.labelPicked',
                defaultMessage:
                  '{window} activity, {llm, plural, one {# model call} other {# model calls}}, {tool, plural, one {# tool call} other {# tool calls}}, selected {from} to {to}',
              },
              {
                window: label,
                llm: trace.stats.llm,
                tool: trace.stats.tool,
                from: dayText(range.from, full.to, { time: true }),
                to: dayText(range.to, full.to, { time: true }),
              },
            )
          : t(
              {
                id: 'trace.strip.label',
                defaultMessage:
                  '{window} activity, {llm, plural, one {# model call} other {# model calls}}, {tool, plural, one {# tool call} other {# tool calls}}',
              },
              { window: label, llm: trace.stats.llm, tool: trace.stats.tool },
            )
      }
      style={{ height: STRIP_HEIGHT }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        const at = share(e);
        setDrag({ x: e.clientX, a: at, b: at });
      }}
      onPointerMove={(e) => {
        if (drag) setDrag({ ...drag, b: share(e) });
      }}
      onPointerUp={(e) => {
        if (!drag) return;
        setDrag(null);
        if (Math.abs(e.clientX - drag.x) < DRAG_MIN_PX) return;
        const b = share(e);
        onRange({
          from: full.from + Math.min(drag.a, b) * span,
          to: full.from + Math.max(drag.a, b) * span,
        });
      }}
      onPointerCancel={() => setDrag(null)}
      onDoubleClick={() => onRange(null)}
    >
      {bars.map((bar) => (
        <span
          key={bar.at}
          className="trc-bk"
          style={{ left: pct((bar.at - full.from) / span), width: pct(bucketMs / span) }}
        >
          {bar.error && <i className="trc-be" />}
          <i className="trc-bl" style={{ height: bar.llm }} />
          <i className="trc-bt" style={{ height: bar.tool }} />
        </span>
      ))}
      {sel && (
        <i className="trc-sel" style={{ left: pct(sel[0]!), width: pct(sel[1]! - sel[0]!) }} />
      )}
      <i className="trc-sph" />
      <span
        className="trc-edge"
        role="slider"
        tabIndex={0}
        aria-label={t({ id: 'trace.strip.from', defaultMessage: 'Selection start' })}
        aria-valuemin={full.from}
        aria-valuemax={to - MIN_VIEW_MS}
        aria-valuenow={from}
        aria-valuetext={dayText(from, full.to, { time: true })}
        style={{ left: pct((from - full.from) / span) }}
        onKeyDown={edgeKey('from', from)}
      />
      <span
        className="trc-edge"
        role="slider"
        tabIndex={0}
        aria-label={t({ id: 'trace.strip.to', defaultMessage: 'Selection end' })}
        aria-valuemin={from + MIN_VIEW_MS}
        aria-valuemax={full.to}
        aria-valuenow={to}
        aria-valuetext={dayText(to, full.to, { time: true })}
        style={{ right: pct((full.to - to) / span) }}
        onKeyDown={edgeKey('to', to)}
      />
    </div>
  );
}
