import { useState } from 'react';
import type { DeliveryContract as Contract } from '@pantheon/domain';
import type { DeliveryView } from '@pantheon/protocol';
import { runCommand } from '../../data/commands';
import { failureText } from '../../data/needs-you';
import { t } from '../../i18n';
import { dayText } from '../../lib/time-text';

export const versionLabel = (version: number) =>
  t({ id: 'project.delivery.contractVersion', defaultMessage: 'Contract v{version}' }, { version });

export const criteriaLines = (source: string) =>
  source
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

export const validCriteria = (lines: string[]) =>
  lines.length >= 1 && lines.length <= 20 && lines.every((line) => line.length <= 500);

export function CriteriaInput({
  value,
  disabled,
  change,
}: {
  value: string;
  disabled: boolean;
  change: (value: string) => void;
}) {
  return (
    <label className="dl-wide pj-rf-fld">
      {t({ id: 'project.delivery.criteria', defaultMessage: 'Acceptance criteria (one per line)' })}
      <textarea
        className="inp"
        rows={3}
        value={value}
        disabled={disabled}
        onChange={(e) => change(e.target.value)}
      />
      {value && !validCriteria(criteriaLines(value)) && (
        <span role="status">
          {t({
            id: 'project.delivery.criteriaLimit',
            defaultMessage: 'Enter 1 to 20 criteria, up to 500 characters each.',
          })}
        </span>
      )}
    </label>
  );
}

function ContractTerms({ contract }: { contract: Contract }) {
  return (
    <>
      <p>
        {contract.accepted
          ? t(
              {
                id: 'project.delivery.contractSigned',
                defaultMessage: 'Accepted by {by} on {date}',
              },
              {
                by: contract.accepted.by,
                date: dayText(contract.accepted.at, Date.now(), { time: true }),
              },
            )
          : t({
              id: 'project.delivery.contractDraft',
              defaultMessage: 'Draft awaiting acceptance',
            })}
      </p>
      <ol>
        {contract.criteria.map((line, index) => (
          <li key={index}>{line}</li>
        ))}
      </ol>
      {contract.focus && (
        <p>
          {t({ id: 'project.delivery.focus', defaultMessage: 'Review focus' })} — {contract.focus}
        </p>
      )}
    </>
  );
}

export function DeliveryContract({
  view,
  stale,
  reload,
}: {
  view: DeliveryView;
  stale: boolean;
  reload: () => void;
}) {
  const { delivery } = view;
  const current = delivery.contract;
  const focus = (current ? current.focus : delivery.focus) ?? '';
  const [draft, setDraft] = useState<{ revision: number; criteria: string; focus: string } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState<number | null>(null);
  const [error, setError] = useState('');
  const locked =
    busy ||
    stale ||
    submitted === delivery.revision ||
    view.stage === 'landed' ||
    view.stage === 'landing';
  const lines = criteriaLines(draft?.criteria ?? '');
  const changed =
    JSON.stringify(lines) !== JSON.stringify(current?.criteria ?? []) ||
    (draft?.focus.trim() ?? '') !== focus;
  const conflict = !!draft && draft.revision !== delivery.revision;
  const canSave = !!draft && !locked && !conflict && changed && validCriteria(lines);
  const history = (view.contract_history ?? []).filter((c) => c.version !== current?.version);
  async function submit(action: 'edit' | 'accept') {
    if (locked || (action === 'edit' ? !canSave : !current || !!current.accepted || !!draft))
      return;
    setBusy(true);
    setError('');
    const result =
      action === 'edit'
        ? await runCommand(
            'delivery.contract.update',
            { delivery_id: delivery.id, criteria: lines, focus: draft!.focus.trim() || null },
            draft!.revision,
          )
        : await runCommand(
            'delivery.contract.accept',
            { delivery_id: delivery.id, version: current!.version },
            delivery.revision,
          );
    if (result.ok) {
      setSubmitted(delivery.revision);
      setDraft(null);
    } else setError(failureText(result.error));
    setBusy(false);
    reload();
  }
  const title = t({ id: 'project.delivery.contract', defaultMessage: 'Delivery contract' });
  return (
    <section className="dl-section" aria-label={title}>
      <header>
        <h3 className="pj-h2">{title}</h3>
        <b>{versionLabel(current?.version ?? 0)}</b>
      </header>
      {current ? (
        <ContractTerms contract={current} />
      ) : (
        <p>
          {t({
            id: 'project.delivery.legacyContract',
            defaultMessage: 'No acceptance criteria recorded.',
          })}
        </p>
      )}
      {history.length > 0 && (
        <details>
          <summary>
            {t(
              {
                id: 'project.delivery.contractHistory',
                defaultMessage: 'Previous contract versions ({count})',
              },
              { count: history.length },
            )}
          </summary>
          {history.map((contract) => (
            <div key={contract.version}>
              <b>{versionLabel(contract.version)}</b>
              <ContractTerms contract={contract} />
            </div>
          ))}
        </details>
      )}
      {draft ? (
        <form
          className="dl-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submit('edit');
          }}
        >
          <CriteriaInput
            value={draft.criteria}
            disabled={busy}
            change={(criteria) => setDraft({ ...draft, criteria })}
          />
          <label className="dl-wide pj-rf-fld">
            {t({ id: 'project.delivery.focus', defaultMessage: 'Review focus' })}
            <textarea
              className="inp"
              rows={2}
              maxLength={2000}
              value={draft.focus}
              disabled={busy}
              onChange={(e) => setDraft({ ...draft, focus: e.target.value })}
            />
          </label>
          {conflict && (
            <div className="dl-wide">
              <p role="status">
                {t({
                  id: 'project.delivery.contractConflict',
                  defaultMessage:
                    'The delivery changed while you were editing. Compare your draft with the current terms above.',
                })}
              </p>
              <button
                type="button"
                className="btn sm"
                disabled={locked}
                onClick={() => {
                  setDraft({ ...draft, revision: delivery.revision });
                  setError('');
                }}
              >
                {t({
                  id: 'project.delivery.keepDraft',
                  defaultMessage: 'Keep draft for current version',
                })}
              </button>
            </div>
          )}
          <div className="pj-rf-row dl-wide">
            <button type="submit" className="btn pri" disabled={!canSave}>
              {t({ id: 'project.delivery.saveContract', defaultMessage: 'Save new version' })}
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => {
                setDraft(null);
                setError('');
              }}
            >
              {t({ id: 'project.delivery.cancel', defaultMessage: 'Cancel' })}
            </button>
          </div>
        </form>
      ) : (
        view.stage !== 'landed' &&
        view.stage !== 'landing' && (
          <div className="pj-rf-row">
            <button
              type="button"
              className="btn sm"
              disabled={locked}
              onClick={() => {
                setError('');
                setDraft({
                  revision: delivery.revision,
                  criteria: (current?.criteria ?? []).join('\n'),
                  focus,
                });
              }}
            >
              {t({ id: 'project.delivery.editContract', defaultMessage: 'Edit contract' })}
            </button>
            {current && !current.accepted && (
              <button
                type="button"
                className="btn"
                disabled={locked}
                onClick={() => void submit('accept')}
              >
                {t({
                  id: 'project.delivery.acceptContract',
                  defaultMessage: 'Accept this version',
                })}
              </button>
            )}
          </div>
        )
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
