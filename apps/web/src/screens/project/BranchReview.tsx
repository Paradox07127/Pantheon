import { useId, useState } from 'react';
import type { RangeReviewSummary } from '@pantheon/protocol';
import { LoadError } from '../../components/LoadError';
import { Skeleton } from '../../components/PanelBoundary';
import { ReviewCoverage } from '../../components/ReviewCoverage';
import { runtimeName } from '../../components/RuntimeGlyph';
import { Select } from '../../components/Select';
import { useBoard } from '../../data/board';
import { whenText } from '../../lib/time-text';
import { useReview } from '../../data/changes';
import { runCommand } from '../../data/commands';
import { failureText } from '../../lib/daemon-text';
import { useProjectQuery } from '../../data/project-read';
import { useRepoBranches, useRepoCompare } from '../../data/repo';
import { useRuntimeStatus } from '../../data/runtime-status';
import { t } from '../../i18n';
import {
  FINDING_OUTCOMES,
  findingOpen,
  findingOutcomeLabel,
  findingOutcomeName,
  findingState,
  type FindingOutcome,
} from '../sessions/inspector-model';
import { shortSha } from '../../data/format';

const rangeEvents = new Set(['review.requested', 'review.reviewer_replaced']);
const shortRef = (ref: string) =>
  /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(ref) ? shortSha(ref) : ref.replace(/^refs\/heads\//, '');
export const branchReviewTitle = () =>
  t({ id: 'project.review.title', defaultMessage: 'Review branch' });

export function ReviewReceipt({
  id,
  root,
  checkout,
}: {
  id: string;
  root?: string;
  checkout?: string;
}) {
  const detail = useReview(id);
  const review = detail.data;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function resolve(finding_id: string, outcome: FindingOutcome) {
    if (!review || busy || detail.stale || detail.error) return;
    setBusy(true);
    setError('');
    const result = await runCommand(
      'review.finding.resolve',
      { review_id: id, finding_id, outcome },
      review.revision,
    );
    if (!result.ok) setError(failureText(result.error));
    detail.reload();
    setBusy(false);
  }
  return (
    <>
      {detail.error && <LoadError message={detail.error} onRetry={detail.reload} />}
      {!review && !detail.error && <Skeleton />}
      {error && <p role="alert">{error}</p>}
      {review && (
        <>
          {review.incomplete && <p role="status">{review.incomplete}</p>}
          {(review.verdicts ?? []).map((v) => (
            <p key={v.session_id ?? v.runtime}>
              <b>
                {t(
                  {
                    id: 'changes.review.verdict',
                    defaultMessage: '{runtime} {verdict, select, pass {passed} other {failed}}',
                  },
                  { runtime: runtimeName(v.runtime), verdict: v.verdict },
                )}
              </b>{' '}
              · {v.summary}
            </p>
          ))}
          {!review.verdicts?.length && (
            <p>
              {t({
                id: 'project.review.noVerdict',
                defaultMessage: 'No explicit verdict recorded.',
              })}
            </p>
          )}
          <ReviewCoverage review={review} />
          {review.range?.source === root &&
            review.range &&
            checkout &&
            checkout !== review.range.to_sha && (
              <p role="status">
                {t(
                  {
                    id: 'project.review.differentHead',
                    defaultMessage:
                      'Current checkout {head} differs from reviewed commit {reviewed}.',
                  },
                  { head: shortSha(checkout), reviewed: shortSha(review.range.to_sha) },
                )}
              </p>
            )}
          {review.workflow_strategy && (
            <details>
              <summary>
                {t({
                  id: 'project.strategy.appliedReceipt',
                  defaultMessage: 'Review strategy receipt',
                })}
              </summary>
              <p>
                {t(
                  {
                    id: 'project.strategy.useState',
                    defaultMessage:
                      '{state, select, applied {Applied to the dispatched prompt} reserved {Reserved before dispatch} other {Skipped}}',
                  },
                  { state: review.workflow_strategy.state },
                )}
              </p>
              <p>
                {t(
                  {
                    id: 'project.strategy.useTrace',
                    defaultMessage:
                      'Adoption {adoption}, candidate {candidate}, release {release}, previous review {prior}',
                  },
                  {
                    adoption: review.workflow_strategy.adoption_id,
                    candidate: review.workflow_strategy.candidate_id,
                    release: review.workflow_strategy.release_id,
                    prior: review.workflow_strategy.previous_review_id,
                  },
                )}
              </p>
              <p>
                {t(
                  {
                    id: 'project.strategy.useHashes',
                    defaultMessage:
                      'Added {bytes} bytes of evidence {evidence}. Prepared prompt {prepared}.',
                  },
                  {
                    bytes: review.workflow_strategy.bytes_added,
                    evidence: review.workflow_strategy.evidence_hash.slice(0, 8),
                    prepared: review.workflow_strategy.prepared_prompt_hash.slice(0, 8),
                  },
                )}
              </p>
              {review.workflow_strategy.dispatched_prompt_hash && (
                <p>
                  {t(
                    {
                      id: 'project.strategy.dispatchedHash',
                      defaultMessage: 'Dispatched prompt digest {hash}',
                    },
                    { hash: review.workflow_strategy.dispatched_prompt_hash.slice(0, 8) },
                  )}
                </p>
              )}
            </details>
          )}
          <details>
            <summary>
              {t({ id: 'project.review.context', defaultMessage: 'Review scope and instructions' })}
            </summary>
            {review.range && <p className="mono">{review.range.source}</p>}
            {review.refs?.focus && <pre>{review.refs.focus}</pre>}
            {review.refs?.paths && <p className="mono">{review.refs.paths.join(', ')}</p>}
            {review.refs?.exclude_deleted === true && (
              <p>
                {t({ id: 'project.review.deletedOut', defaultMessage: 'Deleted files excluded' })}
              </p>
            )}
            {review.refs?.exclude_deleted === false && (
              <p>
                {t({ id: 'project.review.deletedIn', defaultMessage: 'Deleted files included' })}
              </p>
            )}
          </details>
          {review.findings
            .filter((f) => f.status !== 'rejected')
            .map((f) => (
              <article key={f.id} className="pj-card">
                <b>{f.impact}</b>
                <span>
                  {runtimeName(f.runtime)} ·{' '}
                  {f.blocking
                    ? t({ id: 'sessions.panel.review.blocking', defaultMessage: 'Blocker' })
                    : t({ id: 'sessions.panel.review.minor', defaultMessage: 'Minor' })}{' '}
                  · {findingState(f)}
                </span>
                <span className="mono">{f.location}</span>
                <pre>{f.quote}</pre>
                <p>{f.evidence}</p>
                {f.reproduction !== undefined && (
                  <details>
                    <summary>
                      {t({ id: 'project.review.reproduction', defaultMessage: 'Reproduction' })}
                    </summary>
                    <pre>
                      {typeof f.reproduction === 'string'
                        ? f.reproduction
                        : JSON.stringify(f.reproduction, null, 2)}
                    </pre>
                  </details>
                )}
                {findingOpen(f) && (
                  <div className="pj-rf-row">
                    {FINDING_OUTCOMES.map((o) => (
                      <button
                        type="button"
                        key={o}
                        className="btn sm"
                        aria-label={findingOutcomeLabel(f, o)}
                        disabled={busy || !!detail.stale || !!detail.error}
                        onClick={() => void resolve(f.id, o)}
                      >
                        {findingOutcomeName(o)}
                      </button>
                    ))}
                  </div>
                )}
              </article>
            ))}
        </>
      )}
    </>
  );
}

export function BranchReview({ projectId }: { projectId: string }) {
  const root = useBoard((s) => s.board?.projects.find((p) => p.id === projectId)?.roots[0]);
  const branches = useRepoBranches(projectId);
  const runtime = useRuntimeStatus('reviewer');
  const history = useProjectQuery<RangeReviewSummary[]>(
    'project.range_reviews',
    projectId,
    Array.isArray,
    undefined,
    { kinds: rangeEvents },
  );
  const [selected, setSelected] = useState<string | null>(null);
  const [base, setBase] = useState('');
  const [head, setHead] = useState('HEAD');
  const [preview, setPreview] = useState<{ base: string; head: string } | null>(null);
  const compare = useRepoCompare(
    preview ? projectId : null,
    preview?.base ?? '',
    preview?.head ?? '',
  );
  const [focus, setFocus] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const listId = useId();
  const runtimes = runtime.runtimes.filter((r) => !runtime.unavailable[r]);
  const reviewer = picked ?? (runtimes.length === 1 ? runtimes[0]! : '');
  const diff = preview && compare.read;
  const ready = !!(
    diff?.merge_base &&
    diff.from_sha !== diff.to_sha &&
    diff.files.length &&
    !compare.stale &&
    !compare.error
  );
  const current = selected ?? history.read?.[0]?.id;
  const checkedOut =
    branches.error || branches.stale ? undefined : branches.read?.find((b) => b.checked_out);
  function showPreview() {
    setError('');
    setPreview({ base: base.trim(), head: head.trim() });
    if (preview) compare.reload();
  }
  async function start() {
    if (!preview || !ready || !diff || busy || !runtimes.includes(reviewer)) return;
    setBusy(true);
    setError('');
    const result = await runCommand(
      'review.range',
      {
        root: diff.source,
        ...preview,
        expected_range: { from_sha: diff.from_sha, to_sha: diff.to_sha },
        runtimes: [reviewer],
        exclude_deleted: false,
        ...(focus.trim() ? { focus: focus.trim() } : {}),
      },
      null,
    );
    if (result.ok) {
      setSelected((result.value as { review_id: string }).review_id);
      history.reload();
    } else if (result.error.code === 'revision_conflict') {
      setError(
        t({
          id: 'project.review.moved',
          defaultMessage: 'The commits changed. Preview the range again before starting.',
        }),
      );
      setPreview(null);
    } else setError(failureText(result.error));
    setBusy(false);
  }
  return (
    <section className="pj-card pj-branch-review" aria-label={branchReviewTitle()}>
      <h2 className="pj-h2">{branchReviewTitle()}</h2>
      <p>
        {t({
          id: 'project.review.scope',
          defaultMessage:
            'Reviews committed changes from the common ancestor to the head, including deleted files. Uncommitted edits stay outside the review.',
        })}
      </p>
      <div className="pj-rf-row">
        <label className="pj-rf-fld">
          {t({ id: 'project.review.base', defaultMessage: 'Base ref' })}
          <input
            className="inp"
            list={listId}
            placeholder="main / origin/main"
            value={base}
            disabled={busy}
            onChange={(e) => {
              setPreview(null);
              setBase(e.target.value);
            }}
          />
        </label>
        <label className="pj-rf-fld">
          {t({ id: 'project.review.head', defaultMessage: 'Head ref' })}
          <input
            className="inp"
            list={listId}
            value={head}
            disabled={busy}
            onChange={(e) => {
              setPreview(null);
              setHead(e.target.value);
            }}
          />
        </label>
        <datalist id={listId}>
          {branches.read?.map((b) => (
            <option key={b.name} value={`refs/heads/${b.name}`}>
              {b.name}
            </option>
          ))}
        </datalist>
        <button
          type="button"
          className="btn"
          disabled={busy || !base.trim() || !head.trim()}
          onClick={showPreview}
        >
          {t({ id: 'project.review.preview', defaultMessage: 'Preview range' })}
        </button>
        {head.trim() === 'HEAD' && checkedOut && (
          <span className="mono">HEAD · {checkedOut.name}</span>
        )}
      </div>
      {preview && compare.error && <LoadError message={compare.error} onRetry={compare.reload} />}
      {preview && !diff && !compare.error && <Skeleton />}
      {diff && (
        <>
          <p className="mono">
            {diff.source} · {shortSha(diff.from_sha)}…{shortSha(diff.to_sha)}
          </p>
          {!diff.merge_base ? (
            <p>
              {t({
                id: 'project.review.noAncestor',
                defaultMessage: 'These refs have no common ancestor.',
              })}
            </p>
          ) : !diff.files.length || diff.from_sha === diff.to_sha ? (
            <p>
              {t({
                id: 'project.review.empty',
                defaultMessage: 'No committed file changes in this range.',
              })}
            </p>
          ) : (
            <details>
              <summary>
                {t(
                  { id: 'project.review.files', defaultMessage: 'Previewed files ({count})' },
                  { count: diff.files.length },
                )}
              </summary>
              <ul>
                {diff.files.map((f) => (
                  <li key={f.path} className="mono">
                    {f.path}
                  </li>
                ))}
              </ul>
              {diff.truncated && (
                <p>
                  {t({
                    id: 'project.review.truncated',
                    defaultMessage: 'The diff preview is truncated.',
                  })}
                </p>
              )}
            </details>
          )}
        </>
      )}
      {ready && (
        <>
          <label className="pj-rf-fld">
            {t({
              id: 'project.review.focus',
              defaultMessage: 'Goal or acceptance criteria (optional)',
            })}
            <textarea
              className="inp pj-rf-txt"
              rows={2}
              value={focus}
              maxLength={2000}
              disabled={busy}
              onChange={(e) => setFocus(e.target.value)}
            />
          </label>
          <div className="pj-rf-row">
            {runtimes.length > 0 && (
              <Select
                value={reviewer}
                onChange={setPicked}
                options={[
                  ...(reviewer && runtimes.includes(reviewer)
                    ? []
                    : [
                        {
                          value: '',
                          label: t({
                            id: 'project.review.choose',
                            defaultMessage: 'Choose reviewer',
                          }),
                        },
                      ]),
                  ...runtimes.map((value) => ({ value, label: runtimeName(value) })),
                ]}
                aria-label={t({ id: 'project.review.reviewer', defaultMessage: 'Reviewer' })}
                disabled={busy}
              />
            )}
            {runtime.read.state === 'loading' ? (
              <Skeleton />
            ) : runtime.read.state === 'failed' ? (
              <LoadError message={runtime.read.text} onRetry={runtime.refresh} />
            ) : (
              !runtimes.length && (
                <LoadError
                  message={t({
                    id: 'project.review.noReviewer',
                    defaultMessage: 'Connect a runtime with read-only review support.',
                  })}
                  onRetry={runtime.refresh}
                />
              )
            )}
            <button
              type="button"
              className="btn pri"
              disabled={busy || !runtimes.includes(reviewer)}
              onClick={() => void start()}
            >
              {t({ id: 'project.review.start', defaultMessage: 'Start review' })}
            </button>
          </div>
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {history.error && <LoadError message={history.error} onRetry={history.reload} />}
      {!!history.read?.length && (
        <Select
          value={current ?? ''}
          onChange={setSelected}
          options={history.read.map((r) => ({
            value: r.id,
            label: [
              r.runtimes.map(runtimeName).join(', '),
              `${shortRef(r.base)} → ${shortRef(r.head)}`,
              shortSha(r.to_sha),
              r.started_at === null ? r.id.slice(0, 8) : whenText(r.started_at),
            ].join(' · '),
          }))}
          aria-label={t({ id: 'project.review.recent', defaultMessage: 'Recent branch reviews' })}
        />
      )}
      {current && (
        <ReviewReceipt key={current} id={current} root={root} checkout={checkedOut?.sha} />
      )}
    </section>
  );
}
