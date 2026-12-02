import { useState } from 'react';
import type { Delivery } from '@pantheon/domain';
import type { ProjectBranch } from '@pantheon/protocol';
import { LoadError } from '../../components/LoadError';
import { runtimeName } from '../../components/RuntimeGlyph';
import { Select } from '../../components/Select';
import { useBoard } from '../../data/board';
import { runCommand } from '../../data/commands';
import { failureText } from '../../lib/daemon-text';
import { REPOSITORY_KINDS, useProjectQuery } from '../../data/project-read';
import { useRuntimeStatus } from '../../data/runtime-status';
import { t } from '../../i18n';
import { CriteriaInput, criteriaLines, validCriteria } from './DeliveryContract';

export function CreateDelivery({
  projectId,
  created,
  cancel,
}: {
  projectId: string;
  created: (id: string) => void;
  cancel: () => void;
}) {
  const roots = useBoard((s) => s.board?.projects.find((p) => p.id === projectId)?.roots);
  const [rootChoice, setRoot] = useState('');
  const root = rootChoice || roots?.[0] || '';
  const branches = useProjectQuery<ProjectBranch[]>(
    'project.branches',
    root ? projectId : null,
    Array.isArray,
    { root },
    { kinds: REPOSITORY_KINDS },
  );
  const writers = useRuntimeStatus('writer');
  const reviewers = useRuntimeStatus('reviewer');
  const [title, setTitle] = useState('');
  const [branch, setBranch] = useState('');
  const [target, setTarget] = useState('');
  const [writer, setWriter] = useState('');
  const [reviewer, setReviewer] = useState('');
  const [criteria, setCriteria] = useState('');
  const lines = criteriaLines(criteria);
  const [focus, setFocus] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const options = (values: readonly string[], label: (v: string) => string = (v) => v) => [
    { value: '', label: t({ id: 'project.delivery.choose', defaultMessage: 'Choose…' }) },
    ...values.map((v) => ({ value: v, label: label(v) })),
  ];
  const refs = branches.read?.map((b) => b.name) ?? [];
  const writerOptions = writers.runtimes.filter((r) => !writers.unavailable[r]);
  const reviewerOptions = reviewers.runtimes.filter(
    (r) => r !== writer && !reviewers.unavailable[r],
  );
  const destination = target || branches.read?.find((b) => b.checked_out)?.name || '';
  const ready = !!(
    title.trim() &&
    (!criteria || validCriteria(lines)) &&
    root &&
    refs.includes(branch) &&
    refs.includes(destination) &&
    branch !== destination &&
    writerOptions.includes(writer) &&
    reviewerOptions.includes(reviewer) &&
    !branches.stale &&
    !branches.error
  );
  async function submit() {
    if (!ready || busy) return;
    setBusy(true);
    setError('');
    const result = await runCommand(
      'delivery.create',
      {
        project_id: projectId,
        root,
        branch,
        target_branch: destination,
        title: title.trim(),
        writer,
        reviewer,
        ...(lines.length ? { criteria: lines } : {}),
        ...(focus.trim() ? { focus: focus.trim() } : {}),
      },
      null,
    );
    if (result.ok) created((result.value as Delivery).id);
    else {
      setError(failureText(result.error));
      setBusy(false);
    }
  }
  const rootLabel = t({ id: 'project.delivery.root', defaultMessage: 'Project folder' });
  const sourceLabel = t({ id: 'project.delivery.branch', defaultMessage: 'Working branch' });
  const targetLabel = t({ id: 'project.delivery.target', defaultMessage: 'Target branch' });
  const writerLabel = t({ id: 'project.delivery.writer', defaultMessage: 'Writer runtime' });
  const reviewerLabel = t({ id: 'project.delivery.reviewer', defaultMessage: 'Reviewer runtime' });
  return (
    <form
      className="dl-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <label className="pj-rf-fld">
        {t({ id: 'project.delivery.name', defaultMessage: 'Delivery name' })}
        <input
          className="inp"
          value={title}
          maxLength={160}
          disabled={busy}
          onChange={(e) => setTitle(e.target.value)}
        />
      </label>
      <div className="pj-rf-fld">
        <span>{rootLabel}</span>
        <Select
          aria-label={rootLabel}
          value={root}
          disabled={busy || !roots?.length}
          options={(roots ?? []).map((v) => ({ value: v, label: v }))}
          onChange={(v) => {
            setRoot(v);
            setBranch('');
            setTarget('');
          }}
        />
      </div>
      <div className="pj-rf-fld">
        <span>{sourceLabel}</span>
        <Select
          aria-label={sourceLabel}
          value={branch}
          disabled={busy || !refs.length}
          options={options(refs)}
          onChange={setBranch}
        />
      </div>
      <div className="pj-rf-fld">
        <span>{targetLabel}</span>
        <Select
          aria-label={targetLabel}
          value={destination}
          disabled={busy || !refs.length}
          options={options(refs)}
          onChange={setTarget}
        />
      </div>
      <div className="pj-rf-fld">
        <span>{writerLabel}</span>
        <Select
          aria-label={writerLabel}
          value={writer}
          options={options(writerOptions, runtimeName)}
          disabled={busy}
          onChange={(v) => {
            setWriter(v);
            if (v === reviewer) setReviewer('');
          }}
        />
      </div>
      <div className="pj-rf-fld">
        <span>{reviewerLabel}</span>
        <Select
          aria-label={reviewerLabel}
          value={reviewer}
          options={options(reviewerOptions, runtimeName)}
          disabled={busy}
          onChange={setReviewer}
        />
      </div>
      <label className="dl-wide pj-rf-fld">
        {t({ id: 'project.delivery.focus', defaultMessage: 'Review focus' })}
        <textarea
          rows={2}
          className="inp"
          maxLength={2000}
          value={focus}
          disabled={busy}
          onChange={(e) => setFocus(e.target.value)}
        />
      </label>
      <CriteriaInput value={criteria} disabled={busy} change={setCriteria} />
      {branches.error && <LoadError message={branches.error} onRetry={branches.reload} />}
      {writers.read.state === 'failed' && (
        <LoadError message={writers.read.text} onRetry={writers.refresh} />
      )}
      {reviewers.read.state === 'failed' && (
        <LoadError message={reviewers.read.text} onRetry={reviewers.refresh} />
      )}
      {branches.read && refs.length < 2 && (
        <p className="dl-wide">
          {t({
            id: 'project.delivery.twoBranches',
            defaultMessage:
              'Create a local working branch and a separate target branch in this repository.',
          })}
        </p>
      )}
      {reviewers.read.state === 'ready' && writer && !reviewerOptions.length && (
        <p className="dl-wide">
          {t({
            id: 'project.delivery.noReviewer',
            defaultMessage: 'Connect another review-capable runtime to review this writer.',
          })}
        </p>
      )}
      {error && (
        <p className="dl-wide" role="alert">
          {error}
        </p>
      )}
      <div className="pj-rf-row dl-wide">
        <button type="submit" className="btn pri" disabled={!ready || busy}>
          {t({ id: 'project.delivery.create', defaultMessage: 'Create delivery' })}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={cancel}>
          {t({ id: 'project.delivery.cancel', defaultMessage: 'Cancel' })}
        </button>
      </div>
    </form>
  );
}
