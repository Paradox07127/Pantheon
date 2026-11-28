import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ProjectHeatmap } from '@pantheon/protocol';
import { t } from '../../i18n';
import { Empty, useSize } from '../../components/ChartParts';
import {
  dayLabel,
  dayName,
  heatCells,
  hourCells,
  ROW_HEIGHT,
  visibleWindow,
  untitledText,
  type Picked,
} from './model';

/** Width of a heatmap day cell plus its gap, px. */
const HEAT_CELL_PX = 20;
/** Hours whose row writes its hour. */
const HOUR_MARKS = new Set([0, 6, 12, 18]);

/** Sessions by day: the project's commits on top, then one row of call levels per session. */
export function Heatmap({
  heatmap,
  picked,
  onPick,
  onOpenDay,
}: {
  heatmap: ProjectHeatmap;
  picked: string | null;
  onPick: (lane: Picked) => void;
  onOpenDay: (lane: Picked, day: string) => void;
}) {
  const grid = useMemo(() => heatCells(heatmap), [heatmap]);
  const [measure, size] = useSize();
  const [top, setTop] = useState(0);
  const scroller = useRef<HTMLDivElement | null>(null);
  const heatRef = useCallback(
    (el: HTMLDivElement | null) => {
      scroller.current = el;
      measure(el);
    },
    [measure],
  );
  // Today is the last column; keep it in view when the range or the width changes.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [grid.days.length, size.w]);
  // The header and the commit row, one row height each, sit above the session rows.
  const { first, last } = visibleWindow(
    grid.lanes.length,
    Math.max(0, top - 2 * ROW_HEIGHT),
    size.h,
  );
  const days = { gridTemplateColumns: `repeat(${grid.days.length}, minmax(0, 1fr))` };
  const width = {
    minWidth: `calc(220px + 3 * var(--sp-3) + ${grid.days.length * HEAT_CELL_PX}px)`,
  };
  if (grid.lanes.length === 0 && grid.commits.every((c) => c.count === 0))
    return (
      <Empty
        text={t(
          {
            id: 'trace.heat.empty',
            defaultMessage:
              '{days, plural, one {No sessions in the last day} other {No sessions in the last # days}}',
          },
          { days: grid.days.length },
        )}
      />
    );
  return (
    <div className="trc-heat" ref={heatRef} onScroll={(e) => setTop(e.currentTarget.scrollTop)}>
      <div className="trc-hh" style={width} aria-hidden="true">
        <span className="trc-hn" />
        <span className="trc-hds" style={days}>
          {grid.days.map((d) => (
            <span key={d} className="trc-hd" data-m={d.endsWith('-01') || undefined}>
              {dayLabel(d)}
            </span>
          ))}
        </span>
      </div>
      <div className="trc-hc" style={width}>
        <span className="trc-hn" />
        <span className="trc-hds" style={days}>
          {grid.commits.map((c) =>
            c.count ? (
              <span
                key={c.day}
                className="trc-hk"
                role="img"
                aria-label={t(
                  {
                    id: 'trace.heat.commits',
                    defaultMessage: '{day} {count, plural, one {# commit} other {# commits}}',
                  },
                  { day: dayName(c.day), count: c.count },
                )}
              >
                <i />
              </span>
            ) : (
              <span key={c.day} className="trc-hk" />
            ),
          )}
        </span>
      </div>
      <div
        className="trc-hrows"
        role="list"
        aria-label={t({ id: 'trace.lanes.label', defaultMessage: 'Sessions' })}
        style={{ ...width, height: grid.lanes.length * ROW_HEIGHT }}
      >
        {grid.lanes.slice(first, last + 1).map((lane, i) => {
          const index = first + i;
          const at = { key: lane.key, title: lane.title || untitledText() };
          return (
            <div
              key={lane.key}
              className="trc-hr"
              role="listitem"
              aria-posinset={index + 1}
              aria-setsize={grid.lanes.length}
              data-sel={lane.key === picked || undefined}
              style={{ top: index * ROW_HEIGHT }}
            >
              <button type="button" className="trc-hn" onClick={() => onPick(at)}>
                <span>{at.title}</span>
              </button>
              <span className="trc-hds" style={days}>
                {lane.cells.map((c) => (
                  <button
                    key={c.day}
                    type="button"
                    className="trc-hx"
                    data-level={c.level}
                    aria-label={t(
                      {
                        id: 'trace.heat.cell',
                        defaultMessage:
                          '{title} {day} {calls, plural, one {# call} other {# calls}}{errors, plural, =0 {} one {, # error} other {, # errors}}{commits, plural, =0 {} one {, # commit} other {, # commits}}',
                      },
                      {
                        title: at.title,
                        day: dayName(c.day),
                        calls: c.calls,
                        errors: c.errors,
                        commits: c.commits,
                      },
                    )}
                    onClick={() => onOpenDay(at, c.day)}
                  >
                    {c.error && <i className="trc-hxe" />}
                    {c.commits > 0 && <i className="trc-hxc" />}
                  </button>
                ))}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** The project's calls by local hour: one row per hour under the same day columns. */
export function HourHeatmap({
  heatmap,
  onOpenHour,
}: {
  heatmap: ProjectHeatmap;
  onOpenHour: (day: string, hour: number) => void;
}) {
  const grid = useMemo(() => hourCells(heatmap), [heatmap]);
  const [measure, size] = useSize();
  const scroller = useRef<HTMLDivElement | null>(null);
  const heatRef = useCallback(
    (el: HTMLDivElement | null) => {
      scroller.current = el;
      measure(el);
    },
    [measure],
  );
  // Today is the last column; keep it in view when the range or the width changes.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [grid.days.length, size.w]);
  const days = { gridTemplateColumns: `repeat(${grid.days.length}, minmax(0, 1fr))` };
  const width = {
    minWidth: `calc(48px + var(--sp-3) + ${grid.days.length * HEAT_CELL_PX}px)`,
  };
  if (grid.hours.every((d) => d.cells.every((c) => c.calls === 0 && c.errors === 0)))
    return (
      <Empty
        text={t(
          {
            id: 'trace.hours.empty',
            defaultMessage:
              '{days, plural, one {No calls in the last day} other {No calls in the last # days}}',
          },
          { days: grid.days.length },
        )}
      />
    );
  return (
    <div className="trc-heat" ref={heatRef}>
      <div className="trc-hh" data-by="hour" style={width} aria-hidden="true">
        <span className="trc-hn" />
        <span className="trc-hds" style={days}>
          {grid.days.map((d) => (
            <span key={d} className="trc-hd" data-m={d.endsWith('-01') || undefined}>
              {dayLabel(d)}
            </span>
          ))}
        </span>
      </div>
      {Array.from({ length: 24 }, (_, hour) => (
        <div key={hour} className="trc-hy" style={width}>
          <span className="trc-hl" aria-hidden="true">
            {HOUR_MARKS.has(hour)
              ? t({ id: 'trace.hours.mark', defaultMessage: '{hour}:00' }, { hour })
              : ''}
          </span>
          <span className="trc-hds" style={days}>
            {grid.hours.map(({ day, cells }) => {
              const c = cells[hour]!;
              return (
                <button
                  key={day}
                  type="button"
                  className="trc-hx"
                  data-level={c.level}
                  aria-label={t(
                    {
                      id: 'trace.hours.cell',
                      defaultMessage:
                        '{day} {hour}:00 {calls, plural, one {# call} other {# calls}}{errors, plural, =0 {} one {, # error} other {, # errors}}',
                    },
                    { day: dayName(day), hour, calls: c.calls, errors: c.errors },
                  )}
                  onClick={() => onOpenHour(day, hour)}
                >
                  {c.errors > 0 && <i className="trc-hxe" />}
                </button>
              );
            })}
          </span>
        </div>
      ))}
    </div>
  );
}
