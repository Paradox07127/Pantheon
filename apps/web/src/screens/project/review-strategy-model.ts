import type { ReviewStrategyEvidenceView } from '@pantheon/domain';
import { useProjectQuery } from '../../data/project-read';
import { t } from '../../i18n';
import { reasonText } from '../../lib/daemon-text';
export type Operation =
  | 'review_strategy.map'
  | 'review_strategy.verify'
  | 'review_strategy.adopt'
  | 'review_strategy.revoke';
export type StrategyRequest = (
  operation: Operation,
  input: Record<string, unknown>,
  revision: number | null,
) => Promise<boolean>;
export const strategyReason = (reason: string, detail = reasonText(reason)) =>
  t(
    {
      id: 'project.strategy.reason',
      defaultMessage:
        '{reason, select, rsi_provider_unavailable {The trusted RSI evaluator is unavailable. Restore the connection and refresh.} rsi_project_unregistered {Register this repository and its independent checks in RSI before connecting it.} rsi_root_mismatch {The external registration belongs to another repository root.} rsi_checks_missing {The required checks are missing from the registration.} rsi_candidate_suspended {The candidate was suspended. Inspect the external release.} rsi_evidence_unavailable {The trusted evidence is unavailable. Verify the candidate again.} rsi_source_unavailable {A verified source review is unavailable.} rsi_attestation_invalid {The signed evaluation could not be validated.} rsi_scope_mismatch {The evaluation does not match this project, source or implementation.} rsi_insufficient_evidence {The independent checks or paired cases do not meet the adoption criteria.} review_strategy_implementation_changed {The strategy implementation changed. Verify its current version.} review_strategy_runtime_changed {The configured runtime, adapter or model differs from the evaluated settings.} review_strategy_evidence_changed {The evidence or external release changed. Verify it again.} review_strategy_budget {The authorized number of uses was reached.} review_strategy_revoked {The adoption was rolled back.} review_strategy_expired {The adoption deadline passed.} rsi_expired {The evaluation has expired. Verify fresh evidence.} other {{detail}}}',
    },
    { reason, detail },
  );
const events = new Set([
  'review_strategy.mapped',
  'review_strategy.verified',
  'review_strategy.adopted',
  'review_strategy.revoked',
  'review_strategy.reserved',
  'review_strategy.applied',
  'review_strategy.skipped',
  'review.completed',
  'review.failed',
  'review_experiment.started',
  'review_experiment.stopped',
]);
const valid = (value: unknown) =>
  !!value &&
  typeof value === 'object' &&
  'evidence' in value &&
  Array.isArray(value.evidence) &&
  'sources' in value &&
  Array.isArray(value.sources) &&
  'registrations' in value &&
  Array.isArray(value.registrations);
export function useReviewStrategies(projectId: string | null) {
  return useProjectQuery<ReviewStrategyEvidenceView>(
    'project.review_strategy_evidence',
    projectId,
    valid,
    undefined,
    { kinds: events },
  );
}
