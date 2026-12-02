import type { ReactNode } from 'react';
import type { DeliveryView } from '@pantheon/protocol';
import { RuntimeGlyph, runtimeName } from '../../components/RuntimeGlyph';
import { StateGlyph, type GlyphName } from '../../components/SessionStateIcon';
import { t } from '../../i18n';
import { dayText } from '../../lib/time-text';

export type StepState = 'done' | 'now' | 'ready' | 'you' | 'bad' | 'todo' | 'unknown';

const GLYPH: Record<StepState, GlyphName> = {
  done: 'done',
  now: 'running',
  ready: 'ready',
  you: 'question',
  bad: 'failed',
  todo: 'idle',
  unknown: 'reconciling',
};

export interface Step {
  key: string;
  label: string;
  state: StepState;
  detail?: ReactNode;
}

export function Steps({ label, steps, size }: { label: string; steps: Step[]; size?: 'sm' }) {
  return (
    <ol className="dv-steps" data-size={size} aria-label={label}>
      {steps.map((step) => (
        <li key={step.key} data-state={step.state}>
          <span className="dv-step-g">
            <StateGlyph name={GLYPH[step.state]} />
          </span>
          <span className="dv-step-l">{step.label}</span>
          {step.detail && <span className="dv-step-d">{step.detail}</span>}
        </li>
      ))}
    </ol>
  );
}

export const clock = (at: number | null | undefined) =>
  at == null ? null : (
    <time dateTime={new Date(at).toISOString()}>{dayText(at, Date.now(), { time: true })}</time>
  );

export function Sha({ sha, refName }: { sha: string | null | undefined; refName?: string }) {
  return (
    <span className="dv-ref">
      {refName && <code>{refName}</code>}
      <code className="dv-sha" title={sha ?? undefined}>
        {sha ? sha.slice(0, 8) : '—'}
      </code>
    </span>
  );
}

export function Digest({ value }: { value: string }) {
  return (
    <code className="dv-sha" title={value}>
      {value.slice(0, 8)}
    </code>
  );
}

export function Place({ path, className }: { path: string; className?: string }) {
  return (
    <span className={className ? 'dv-place ' + className : 'dv-place'} title={path}>
      {path
        .replace(/[\\/]+$/, '')
        .split(/[\\/]/)
        .at(-1) || path}
    </span>
  );
}

export function Who({ runtime, role }: { runtime: string; role?: string }) {
  const name = runtimeName(runtime);
  return (
    <span className="dv-who" aria-label={role ? role + ' ' + name : undefined}>
      <RuntimeGlyph runtime={runtime} size={14} />
      <span>{name}</span>
    </span>
  );
}

export function Flow() {
  return (
    <svg className="dv-flow" width="24" height="10" viewBox="0 0 24 10" aria-hidden="true">
      <path d="M1 5h20M17 1.5 21 5l-4 3.5" fill="none" stroke="currentColor" strokeWidth="1.25" />
    </svg>
  );
}

export const stageTone = (stage: DeliveryView['stage']): StepState =>
  stage === 'landed'
    ? 'done'
    : stage === 'reviewing' || stage === 'landing'
      ? 'now'
      : stage === 'fix' || stage === 'blocked'
        ? 'bad'
        : stage === 'review' || stage === 'land'
          ? 'ready'
          : stage === 'unavailable'
            ? 'unknown'
            : 'now';

export function deliverySteps(view: DeliveryView): Step[] {
  const { stage, delivery } = view;
  const contract = delivery.contract;
  const lastReview = view.reviews.reduce<DeliveryView['reviews'][number] | undefined>(
    (latest, review) =>
      !latest || (review.started_at ?? 0) >= (latest.started_at ?? 0) ? review : latest,
    undefined,
  );
  const landed = view.landings.find((a) => a.state === 'landed');
  const order = ['writing', 'review', 'reviewing', 'fix', 'land', 'landing', 'blocked', 'landed'];
  const at = order.indexOf(stage);
  const past = (from: string) => at >= order.indexOf(from);
  return [
    {
      key: 'contract',
      label: t({ id: 'project.delivery.step.contract', defaultMessage: 'Contract' }),
      state: !contract ? 'todo' : contract.accepted ? 'done' : 'you',
      detail: contract && <span>v{contract.version}</span>,
    },
    {
      key: 'write',
      label: t({ id: 'project.delivery.step.write', defaultMessage: 'Write' }),
      state:
        stage === 'unavailable'
          ? 'unknown'
          : stage === 'writing' ||
              stage === 'fix' ||
              (stage === 'blocked' && view.next_actor === delivery.writer)
            ? 'now'
            : 'done',
      detail: <Who runtime={delivery.writer} />,
    },
    {
      key: 'review',
      label: t({ id: 'project.delivery.step.review', defaultMessage: 'Review' }),
      state:
        stage === 'unavailable'
          ? 'unknown'
          : stage === 'review'
            ? 'ready'
            : stage === 'reviewing'
              ? 'now'
              : stage === 'fix'
                ? 'bad'
                : past('land')
                  ? 'done'
                  : 'todo',
      detail: (
        <>
          <Who runtime={delivery.reviewer} />
          {lastReview?.head_sha && (
            <code className="dv-sha">{lastReview.head_sha.slice(0, 8)}</code>
          )}
        </>
      ),
    },
    {
      key: 'land',
      label: t({ id: 'project.delivery.step.land', defaultMessage: 'Gate and land' }),
      state:
        stage === 'unavailable'
          ? 'unknown'
          : stage === 'land'
            ? 'ready'
            : stage === 'landing'
              ? 'now'
              : stage === 'blocked'
                ? 'bad'
                : stage === 'landed'
                  ? 'done'
                  : 'todo',
      detail: landed?.to_sha && <code className="dv-sha">{landed.to_sha.slice(0, 8)}</code>,
    },
  ];
}

export function lifecycle(
  times: (number | null | undefined)[],
  end: StepState,
): { state: StepState; detail: ReactNode }[] {
  const reached = times.findLastIndex((at) => at != null);
  const stop = Math.min(reached + 1, times.length - 1);
  return times.map((at, i) => ({
    state:
      end === 'done' || (at != null && i < stop) || (at != null && i === stop && end !== 'bad')
        ? 'done'
        : i === stop
          ? end
          : 'todo',
    detail: clock(at),
  }));
}
