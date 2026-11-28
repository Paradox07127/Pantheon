import { useMemo, type RefObject } from 'react';
import { X } from 'lucide-react';
import { DiffCounts } from '../../components/DiffCounts';
import { ReadStatus } from '../../components/ReadStatus';
import type { TraceTimeEvidence } from '@pantheon/domain';
import type { TraceStats } from '@pantheon/protocol';
import { useProjectHeatmap, useSessionTrace, useTraceTime } from '../../data/trace';
import { t } from '../../i18n';
import { listedTitle } from '../../lib/daemon-text';
import { Failure, Skeleton } from '../../components/PanelBoundary';
import { durationText } from '../../lib/time-text';
import { tokenText } from '../../lib/number-text';
import { laneAnalysis, laneStats, type Picked } from './model';
import { TraceTimeChart } from './TraceTimeChart';

/** The Git commit count is left out while it is unknown (null). */
const statNums = (
  s: TraceStats,
  commits: number | null,
): { head: [string, string][]; tail: [string, string][] } => ({
  head: [
    [t({ id: 'trace.stat.duration', defaultMessage: 'Duration' }), durationText(s.active_ms)],
    [t({ id: 'trace.stat.turns', defaultMessage: 'Turns' }), String(s.turns)],
    [t({ id: 'trace.stat.modelCalls', defaultMessage: 'Model calls' }), String(s.llm)],
    [t({ id: 'trace.stat.toolCalls', defaultMessage: 'Tool calls' }), String(s.tool)],
  ],
  tail: [
    ['token', tokenText(s.tokens.input + s.tokens.output)],
    ...(commits === null
      ? []
      : [
          [t({ id: 'trace.stat.commits', defaultMessage: 'Commits' }), String(commits)] as [
            string,
            string,
          ],
        ]),
  ],
});

const num = ([label, value]: [string, string]) => (
  <div key={label} className="trc-num" role="img" aria-label={`${label} ${value}`}>
    <b aria-hidden="true">{value}</b>
    <span aria-hidden="true">{label}</span>
  </div>
);

/** One lane's totals, busiest tools and files, and commits. */
export function Analysis({
  projectId,
  lane,
  over,
  now,
  panel,
  onClose,
  onTimeEvidence,
}: {
  projectId: string | null;
  lane: Picked;
  /** Lies over the lanes instead of beside them. */
  over: boolean;
  /** Where an open turn ends. */
  now: number;
  panel: RefObject<HTMLElement | null>;
  onClose: () => void;
  onTimeEvidence: (evidence: TraceTimeEvidence) => void;
}) {
  const trace = useSessionTrace(projectId, lane.key);
  const heat = useProjectHeatmap(projectId, 'all');
  const spans = trace.data?.spans;
  const live = spans?.some((span) => span.kind === 'turn' && span.status === 'running');
  const time = useTraceTime(projectId, lane.key, undefined, live ? now : undefined);
  const commits = heat.data?.commits;
  const stats = useMemo(() => spans && laneStats(spans, now), [spans, now]);
  const found = useMemo(
    () => spans && laneAnalysis(spans, commits ?? [], lane.key),
    [spans, commits, lane.key],
  );
  const nums = stats && found && statNums(stats, commits ? found.commits.length : null);
  return (
    <aside
      ref={panel}
      className="trc-an"
      aria-label={t({ id: 'trace.analysis.label', defaultMessage: 'Session analysis' })}
      data-over={over || undefined}
    >
      <div className="trc-an-h">
        <h2>{trace.data ? listedTitle(trace.data.lane) : lane.title}</h2>
        <button
          type="button"
          className="ib"
          aria-label={t({ id: 'trace.analysis.close', defaultMessage: 'Close session analysis' })}
          onClick={onClose}
        >
          <X aria-hidden="true" />
        </button>
      </div>
      {trace.data && (
        <ReadStatus
          label={t({ id: 'trace.read.session', defaultMessage: 'Session trace' })}
          {...trace}
          inner
        />
      )}
      <TraceTimeChart query={time} titleOf={() => lane.title} onEvidence={onTimeEvidence} />
      {nums && stats && found ? (
        <>
          <div className="trc-nums">
            {nums.head.map(num)}
            {num([t({ id: 'trace.stat.errors', defaultMessage: 'Errors' }), String(stats.error)])}
            {nums.tail.map(num)}
          </div>
          {heat.data ? (
            <ReadStatus
              label={t({ id: 'trace.read.commits', defaultMessage: 'Commit history' })}
              {...heat}
              inner
            />
          ) : (
            heat.error && <Failure error={heat.error} onRetry={heat.reload} />
          )}
          {found.tools.length > 0 && (
            <ul
              className="trc-an-l"
              aria-label={t({ id: 'trace.analysis.tools', defaultMessage: 'Tools' })}
            >
              {found.tools.map((t) => (
                <li key={t.name}>
                  <span className="trc-an-t">{t.name}</span>
                  <b>{t.count}</b>
                </li>
              ))}
            </ul>
          )}
          {found.files.length > 0 && (
            <ul
              className="trc-an-l"
              aria-label={t({ id: 'trace.analysis.files', defaultMessage: 'Files' })}
            >
              {found.files.map((f) => (
                <li key={f.path}>
                  <span className="trc-an-p" title={f.path}>
                    <bdi>{f.path}</bdi>
                  </span>
                  <b>{f.count}</b>
                </li>
              ))}
            </ul>
          )}
          {found.commits.length > 0 && (
            <ul
              className="trc-an-l"
              aria-label={t({ id: 'trace.analysis.commits', defaultMessage: 'Commits' })}
            >
              {found.commits.map((c) => (
                <li key={c.sha}>
                  <code className="trc-an-sha">{c.sha.slice(0, 7)}</code>
                  <span className="trc-an-t" title={c.subject}>
                    {c.subject}
                  </span>
                  <span className="trc-an-d">
                    <DiffCounts additions={c.added} deletions={c.removed} />
                  </span>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : trace.error ? (
        <Failure error={trace.error} onRetry={trace.reload} />
      ) : (
        <Skeleton />
      )}
    </aside>
  );
}
