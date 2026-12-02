import { useState } from 'react';
import { Select } from '../../components/Select';
import { LoadError } from '../../components/LoadError';
import { Skeleton } from '../../components/PanelBoundary';
import { runCommand } from '../../data/commands';
import { failureText } from '../../lib/daemon-text';
import { t } from '../../i18n';
import { ReviewReceipt } from './BranchReview';
import { strategyReason, type useReviewStrategies, type Operation } from './review-strategy-model';
import { ReviewStrategyEvidencePanel } from './ReviewStrategyEvidence';
import { Digest, Place } from './delivery-visuals';

const pick = () => ({
  value: '',
  label: t({ id: 'project.delivery.choose', defaultMessage: 'Choose…' }),
});

export function ReviewStrategyPanel({
  projectId,
  experimentActive,
  read,
}: {
  projectId: string;
  experimentActive: boolean;
  read: ReturnType<typeof useReviewStrategies>;
}) {
  const view = read.read;
  const mapping = view?.mapping;
  const [edit, setEdit] = useState(false);
  const [root, setRoot] = useState('');
  const [external, setExternal] = useState('');
  const [checks, setChecks] = useState<string[]>([]);
  const [chosenSource, setSource] = useState<{ id: string; hash: string; mapping: number } | null>(
    null,
  );
  const [candidate, setCandidate] = useState('');
  const [sourceOpen, setSourceOpen] = useState<string | null>(null);
  const [baseRevision, setBaseRevision] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pending, setPending] = useState<{
    operation: Operation;
    id: string;
    revision: number;
  } | null>(null);
  const registrations = view?.registrations ?? [];
  const roots = [...new Set(registrations.map((r) => r.root))];
  const selectedRoot = root || (roots.length === 1 ? roots[0]! : '');
  const registered = registrations.filter((r) => r.root === selectedRoot);
  const selectedExternal =
    external || (registered.length === 1 ? registered[0]!.external_project : '');
  const registration = registered.find((r) => r.external_project === selectedExternal);
  const selected = view?.sources.find(
    (s) =>
      s.review_id === chosenSource?.id &&
      s.source_hash === chosenSource.hash &&
      chosenSource.mapping === mapping?.revision &&
      s.root === mapping?.root,
  );
  const resultRows =
    pending?.operation === 'review_strategy.map'
      ? mapping
        ? [mapping]
        : []
      : pending?.operation === 'review_strategy.verify'
        ? view?.evidence
        : view?.adoptions;
  const waiting =
    !!pending && !resultRows?.some((r) => r.id === pending.id && r.revision >= pending.revision);
  const locked = !view || read.stale || !!read.error || busy || waiting;
  const online = view?.provider_status === 'ready';
  const mapConflict = (mapping?.revision ?? null) !== baseRevision;
  const canMap =
    !locked &&
    online &&
    !!registration &&
    checks.length > 0 &&
    checks.length <= 12 &&
    !mapConflict &&
    checks.every((id) => registration.checks.some((c) => c.id === id));
  const canVerify =
    !locked && online && !!selected && /^[A-Za-z0-9_-]{1,100}$/.test(candidate.trim()) && !!mapping;
  async function request(
    operation: Operation,
    input: Record<string, unknown>,
    revision: number | null,
  ) {
    if (locked) return false;
    setBusy(true);
    setError('');
    const result = await runCommand(operation, input, revision);
    if (result.ok) {
      const row = result.value as { id?: string; revision?: number } | null;
      if (row?.id && typeof row.revision === 'number')
        setPending({ operation, id: row.id, revision: row.revision });
    } else setError(strategyReason(result.error.code, failureText(result.error)));
    setBusy(false);
    read.reload();
    return result.ok;
  }
  const reset = (nextRoot: string, nextExternal = '') => {
    setRoot(nextRoot);
    setExternal(nextExternal);
    setChecks([]);
  };
  const editMapping = () => {
    setBaseRevision(mapping?.revision ?? null);
    setRoot(mapping?.root ?? '');
    setExternal(mapping?.external_project ?? '');
    setChecks(mapping?.required_checks ?? []);
    setEdit(true);
    setError('');
  };
  const title = t({ id: 'project.strategy.title', defaultMessage: 'Review strategy' });
  const rootLabel = t({ id: 'project.strategy.root', defaultMessage: 'Project root' });
  const projectLabel = t({
    id: 'project.strategy.externalProject',
    defaultMessage: 'RSI project key',
  });
  const sourceLabel = t({ id: 'project.strategy.source', defaultMessage: 'Source review ID' });
  return (
    <section className="dl-section" aria-label={title}>
      <header>
        <h3 className="pj-h2">{title}</h3>
      </header>
      <div>
        <button className="btn sm" type="button" onClick={read.reload}>
          {t({ id: 'project.strategy.refresh', defaultMessage: 'Refresh strategy status' })}
        </button>
      </div>
      {read.error && <LoadError message={read.error} onRetry={read.reload} />}
      {!view && !read.error && <Skeleton />}
      {view && (
        <>
          {view.reason && <p role="status">{strategyReason(view.reason)}</p>}
          {!online && view.reason !== 'rsi_provider_unavailable' && (
            <p role="status">{strategyReason('rsi_provider_unavailable')}</p>
          )}
          {mapping ? (
            <div>
              <p>
                {t(
                  {
                    id: 'project.strategy.mapping',
                    defaultMessage: 'Mapped RSI project {project}, revision {version}',
                  },
                  { project: mapping.external_project, version: mapping.revision },
                )}
              </p>
              <p>
                <Place path={mapping.root} /> — <code>{mapping.family}</code>
              </p>
              <p>
                {t(
                  {
                    id: 'project.strategy.mappedChecks',
                    defaultMessage: 'Required checks: {checks}',
                  },
                  { checks: mapping.required_checks.join(', ') },
                )}
              </p>
              {!edit && online && (
                <button type="button" className="btn sm" disabled={locked} onClick={editMapping}>
                  {t({ id: 'project.strategy.editMapping', defaultMessage: 'Edit mapping' })}
                </button>
              )}
            </div>
          ) : (
            <p>
              {t({ id: 'project.strategy.unmapped', defaultMessage: 'No RSI project mapping.' })}
            </p>
          )}
          {!registration && !registrations.length && online && !view.reason && (
            <p>{strategyReason('rsi_project_unregistered')}</p>
          )}
          {(!mapping || edit) && !!registrations.length && (
            <form
              className="dl-form"
              onSubmit={async (e) => {
                e.preventDefault();
                if (
                  canMap &&
                  (await request(
                    'review_strategy.map',
                    {
                      project_id: projectId,
                      root: selectedRoot,
                      external_project: selectedExternal,
                      required_checks: checks,
                    },
                    baseRevision,
                  ))
                )
                  setEdit(false);
              }}
            >
              <div className="dl-wide pj-rf-fld">
                <span>{rootLabel}</span>
                <Select
                  aria-label={rootLabel}
                  options={[pick(), ...roots.map((v) => ({ value: v, label: v }))]}
                  value={selectedRoot}
                  disabled={busy || !online}
                  onChange={(r) => reset(r)}
                />
              </div>
              <div className="dl-wide pj-rf-fld">
                <span>{projectLabel}</span>
                <Select
                  aria-label={projectLabel}
                  options={[
                    pick(),
                    ...registered.map((r) => ({
                      value: r.external_project,
                      label: r.external_project,
                    })),
                  ]}
                  value={selectedExternal}
                  disabled={busy || !online}
                  onChange={(v) => reset(selectedRoot, v)}
                />
              </div>
              {registration && (
                <fieldset className="dl-wide">
                  <legend>
                    {t({ id: 'project.strategy.checks', defaultMessage: 'Required checks' })}
                  </legend>
                  {registration.checks.map((c) => (
                    <label key={c.id} className="pj-rf-row">
                      <input
                        type="checkbox"
                        aria-label={c.id}
                        checked={checks.includes(c.id)}
                        disabled={
                          busy || !online || (!checks.includes(c.id) && checks.length >= 12)
                        }
                        onChange={(e) =>
                          setChecks(
                            e.target.checked
                              ? [...checks, c.id]
                              : checks.filter((id) => id !== c.id),
                          )
                        }
                      />
                      <code>{c.id}</code>
                      <span>{c.scope}</span>
                    </label>
                  ))}
                </fieldset>
              )}
              {mapConflict && (
                <p className="dl-wide" role="status">
                  {t({
                    id: 'project.strategy.mapConflict',
                    defaultMessage:
                      'The mapping changed. Reopen the editor to check the latest configuration.',
                  })}
                </p>
              )}
              <div className="pj-rf-row dl-wide">
                <button type="submit" className="btn" disabled={!canMap}>
                  {t({ id: 'project.strategy.connect', defaultMessage: 'Connect RSI project' })}
                </button>
                {edit && (
                  <button type="button" className="btn sm" onClick={() => setEdit(false)}>
                    {t({ id: 'project.delivery.cancel', defaultMessage: 'Cancel' })}
                  </button>
                )}
              </div>
            </form>
          )}
          {mapping && (
            <form
              className="dl-form"
              onSubmit={async (e) => {
                e.preventDefault();
                if (canVerify)
                  await request(
                    'review_strategy.verify',
                    {
                      project_id: projectId,
                      review_id: selected!.review_id,
                      candidate_id: candidate.trim(),
                    },
                    mapping.revision,
                  );
              }}
            >
              <div className="dl-wide pj-rf-fld">
                <span>{sourceLabel}</span>
                <Select
                  aria-label={sourceLabel}
                  value={selected?.review_id ?? ''}
                  options={[
                    pick(),
                    ...view.sources
                      .filter((s) => s.root === mapping.root)
                      .map((s) => ({ value: s.review_id, label: s.review_id })),
                  ]}
                  disabled={busy}
                  onChange={(id) => {
                    const source = view.sources.find(
                      (s) => s.review_id === id && s.root === mapping.root,
                    );
                    setSource(
                      source ? { id, hash: source.source_hash, mapping: mapping.revision } : null,
                    );
                    setCandidate('');
                    setSourceOpen(null);
                  }}
                />
              </div>
              {!view.sources.some((s) => s.root === mapping.root) && (
                <p className="dl-wide">{strategyReason('rsi_source_unavailable')}</p>
              )}
              {selected && (
                <div className="dl-wide">
                  <p>
                    <code>
                      {selected.range.base}…{selected.range.head}
                    </code>
                  </p>
                  <p>
                    {t(
                      {
                        id: 'project.strategy.sourceTrial',
                        defaultMessage:
                          'Experiment {experiment}, delivery {delivery}, contract v{version}',
                      },
                      {
                        experiment: selected.experiment_id,
                        delivery: selected.delivery_id,
                        version: selected.contract_version,
                      },
                    )}
                  </p>
                  <p>
                    <code>
                      {selected.runtime} / {selected.model} / {selected.effort}
                    </code>
                  </p>
                  <button
                    className="btn sm"
                    type="button"
                    aria-expanded={sourceOpen === selected.review_id}
                    onClick={() =>
                      setSourceOpen(sourceOpen === selected.review_id ? null : selected.review_id)
                    }
                  >
                    {t({
                      id: 'project.strategy.sourceReceipt',
                      defaultMessage: 'Open source review receipt',
                    })}
                  </button>
                  <details>
                    <summary>
                      {t({
                        id: 'project.strategy.sourceDigests',
                        defaultMessage: 'Inspect source digests',
                      })}
                    </summary>
                    <p>
                      <Digest value={selected.source_hash} />
                    </p>
                    <p>
                      {t(
                        {
                          id: 'project.strategy.sourcePrompts',
                          defaultMessage:
                            'Prepared prompt {prepared}. Dispatched prompt {dispatched}.',
                        },
                        {
                          prepared: selected.prepared_prompt_hash,
                          dispatched: selected.dispatched_prompt_hash,
                        },
                      )}
                    </p>
                  </details>
                  {sourceOpen === selected.review_id && (
                    <ReviewReceipt id={selected.review_id} root={selected.root} />
                  )}
                </div>
              )}
              <label className="dl-wide pj-rf-fld">
                {t({ id: 'project.strategy.candidateId', defaultMessage: 'RSI candidate ID' })}
                <input
                  className="inp mono"
                  value={candidate}
                  pattern="[A-Za-z0-9_\-]{1,100}"
                  maxLength={100}
                  disabled={busy || !online}
                  onChange={(e) => setCandidate(e.target.value)}
                />
              </label>
              <div className="dl-wide">
                <button type="submit" className="btn" disabled={!canVerify}>
                  {t({
                    id: 'project.strategy.verify',
                    defaultMessage: 'Verify evaluation evidence',
                  })}
                </button>
              </div>
            </form>
          )}
          <ReviewStrategyEvidencePanel
            projectId={projectId}
            view={view}
            locked={locked}
            error={error}
            clearError={() => setError('')}
            experimentActive={experimentActive}
            request={request}
          />
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
