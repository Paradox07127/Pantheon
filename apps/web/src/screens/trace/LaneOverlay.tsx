import { useMemo, type CSSProperties } from 'react';
import { PreviewCard } from '@base-ui/react/preview-card';
import { t } from '../../i18n';
import { listText } from '../../lib/list-text';
import { clockText, dayText } from '../../lib/time-text';
import { tokenText, usdText } from '../../lib/number-text';
import { eventText } from './ActivityList';
import {
  ROW_HEIGHT,
  type TraceEvent,
  type TraceLaneView,
  type TraceRow,
  type TraceTurn,
  type TraceWindow,
} from './model';
import './timeline-overlay.css';

const MARK_PX = 8;
const NOW_LAG_MS = 60_000;

const pct = (share: number) => `${share * 100}%`;

export function eventClock(at: number, end: number): string {
  return new Date(at).toDateString() === new Date(end).toDateString()
    ? clockText(at, { seconds: true })
    : dayText(at, end, { time: true });
}

export const laneOf = (lanes: readonly TraceLaneView[], sessionId: string) =>
  lanes.find((l) => l.lane.key === sessionId || l.lane.session_id === sessionId);

export function turnAt(turns: readonly TraceTurn[], at: number): TraceTurn | null {
  let found: TraceTurn | null = null;
  for (const turn of turns)
    if (turn.start !== null && turn.start <= at && (!found || turn.start >= found.start!))
      found = turn;
  return found;
}

export function EventCard({
  event,
  title,
  end,
  turn,
}: {
  event: TraceEvent;
  title: string;
  end: number;
  turn: TraceTurn | null;
}) {
  const tokens = turn?.tokens && turn.tokens.input + turn.tokens.output;
  return (
    <>
      <b className="tlo-ch">{eventText(event)}</b>
      <span className="tlo-cm">{title}</span>
      <span className="tlo-ct">{eventClock(event.at, end)}</span>
      {(tokens != null || turn?.cost_usd != null) && (
        <dl className="tlo-ckv">
          {tokens != null && (
            <>
              <dt>{t({ id: 'trace.overlay.tokens', defaultMessage: 'Turn tokens' })}</dt>
              <dd>{tokenText(tokens)}</dd>
            </>
          )}
          {turn?.cost_usd != null && (
            <>
              <dt>{t({ id: 'trace.overlay.cost', defaultMessage: 'Turn cost' })}</dt>
              <dd>{usdText(turn.cost_usd)}</dd>
            </>
          )}
        </dl>
      )}
    </>
  );
}

interface LaneOverlayProps {
  rows: readonly TraceRow[];
  first: number;
  count: number;
  axis: { position: (at: number) => number };
  view: TraceWindow;
  events: readonly TraceEvent[] | null;
  now: number;
}

export function LaneOverlay({ rows, first, count, axis, view, events, now }: LaneOverlayProps) {
  const failures = useMemo(() => {
    const bySession = new Map<string, TraceEvent[]>();
    for (const event of events ?? [])
      if (event.what === 'gate_failed' && event.at >= view.from && event.at <= view.to)
        bySession.set(event.sessionId, [...(bySession.get(event.sessionId) ?? []), event]);
    return bySession;
  }, [events, view.from, view.to]);
  const height = count * ROW_HEIGHT;
  const live = now >= view.from && now - view.to <= NOW_LAG_MS;
  return (
    <div className="tlo-layer" style={{ height, marginTop: -height }}>
      <span className="tlo-col">
        {rows.map((row, i) => {
          if (row.kind !== 'session') return null;
          const lane = row.lane.lane;
          const marks = [
            ...(failures.get(lane.key) ?? []),
            ...(lane.session_id && lane.session_id !== lane.key
              ? (failures.get(lane.session_id) ?? [])
              : []),
          ];
          return marks.map((event) => (
            <PreviewCard.Root key={event.id}>
              <PreviewCard.Trigger
                render={
                  <span
                    className="tlo-mark"
                    role="img"
                    aria-label={listText(
                      eventText(event),
                      lane.title,
                      eventClock(event.at, view.to),
                    )}
                    style={
                      {
                        left: pct(axis.position(event.at)),
                        top: (first + i) * ROW_HEIGHT + (ROW_HEIGHT - MARK_PX) / 2,
                        '--mark-at': axis.position(event.at),
                      } as CSSProperties
                    }
                  />
                }
              />
              <PreviewCard.Portal>
                <PreviewCard.Positioner side="top" sideOffset={8} style={{ zIndex: 40 }}>
                  <PreviewCard.Popup className="pop tlo-card">
                    <EventCard
                      event={event}
                      title={lane.title}
                      end={view.to}
                      turn={turnAt(row.lane.turns, event.at)}
                    />
                  </PreviewCard.Popup>
                </PreviewCard.Positioner>
              </PreviewCard.Portal>
            </PreviewCard.Root>
          ));
        })}
        {live && (
          <i
            className="tlo-now"
            aria-hidden="true"
            style={{ left: pct(axis.position(Math.min(now, view.to))) }}
          />
        )}
      </span>
    </div>
  );
}

type Swatch = 'run' | 'wait' | 'review' | 'merge' | 'gate' | 'idle' | 'queue';
const LEGEND: { swatch: Swatch; readonly label: string }[] = [
  {
    swatch: 'run',
    get label() {
      return t({ id: 'trace.laneState.run', defaultMessage: 'Working' });
    },
  },
  {
    swatch: 'wait',
    get label() {
      return t({ id: 'trace.laneState.wait', defaultMessage: 'Waiting on you' });
    },
  },
  {
    swatch: 'review',
    get label() {
      return t({ id: 'trace.laneState.review', defaultMessage: 'Ready for review' });
    },
  },
  {
    swatch: 'merge',
    get label() {
      return t({ id: 'trace.laneState.merge', defaultMessage: 'Merging' });
    },
  },
  {
    swatch: 'gate',
    get label() {
      return t({ id: 'trace.event.gateFailed', defaultMessage: 'Checks failed' });
    },
  },
  {
    swatch: 'idle',
    get label() {
      return t({ id: 'trace.laneState.idle', defaultMessage: 'Idle' });
    },
  },
  {
    swatch: 'queue',
    get label() {
      return t({ id: 'trace.laneState.queue', defaultMessage: 'Queued' });
    },
  },
];

export function LaneLegend() {
  return (
    <div className="legend tlo-legend">
      {LEGEND.map((item) => (
        <span key={item.swatch} className="tlo-li">
          <i className="tlo-sw" data-swatch={item.swatch} aria-hidden="true" />
          {item.label}
        </span>
      ))}
    </div>
  );
}
