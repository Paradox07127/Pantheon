import type { ProjectPlanView, ProjectSummary, WorkbenchSession } from '@pantheon/protocol';
import { Clip } from '../../components/Clip';
import { RuntimeGlyph, runtimeName } from '../../components/RuntimeGlyph';
import { shortSha } from '../../data/format';
import { ageText, useNow } from '../../data/needs-you';
import { t } from '../../i18n';
import { durationText } from '../../lib/time-text';
import { sessionRow } from '../sessions/model';
import { statusCounts } from './project-model';

export function StatusPanel({
  summary,
  main,
  latest,
}: {
  summary: ProjectSummary | undefined;
  main: WorkbenchSession | null;
  latest: ProjectPlanView['latest_landing'];
}) {
  const now = useNow(60_000);
  const cells = statusCounts(summary);
  const states = cells.filter((cell) => cell.key !== 'today');
  const today = cells.find((cell) => cell.key === 'today')!;
  return (
    <section
      className="pj-stat"
      aria-label={t({ id: 'project.status.label', defaultMessage: 'Project status' })}
      aria-busy={!summary || undefined}
    >
      {main && (
        <div className="pj-say">
          <span className="pj-rt" role="img" aria-label={runtimeName(main.runtime)}>
            <RuntimeGlyph runtime={main.runtime} />
          </span>
          <span className="pj-st">{sessionRow(main).title}</span>
          {main.recap?.headline && <Clip text={main.recap.headline} className="pj-hl" />}
          <span className="pj-ago">{ageText(Date.parse(main.last_activity_at), now)}</span>
        </div>
      )}
      <div className="pj-pulse">
        {states.map((cell) => (
          <span
            key={cell.key}
            className="pj-k"
            data-k={cell.key}
            data-zero={!cell.count || undefined}
          >
            <i className="pj-dot" />
            <span className="kpi">{cell.count}</span>
            <span className="cap">{cell.label}</span>
            {cell.longest !== undefined && (
              <span className="pj-dl">
                {t(
                  { id: 'project.status.longest', defaultMessage: 'Longest {duration}' },
                  { duration: durationText(cell.longest) },
                )}
              </span>
            )}
          </span>
        ))}
        <i className="pj-vsep" />
        <span className="pj-k" data-k="today" data-zero={!today.count || undefined}>
          <span className="kpi">{today.count}</span>
          <span className="cap">{today.label}</span>
        </span>
        {latest && (
          <span className="pj-k pj-last">
            <span className="cap">
              {t({ id: 'project.status.latestLanding', defaultMessage: 'Latest landing' })}
            </span>
            <span className="mono pj-sha">{shortSha(latest.sha)}</span>
            <Clip text={latest.title} className="pj-lt" />
            <span className="pj-dl">{ageText(Date.parse(latest.at), now)}</span>
          </span>
        )}
      </div>
    </section>
  );
}
