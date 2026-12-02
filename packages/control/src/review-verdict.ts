import type { Review, ReviewFinding } from '@pantheon/domain';

export const blockingUnresolved = (finding: ReviewFinding) =>
  finding.blocking &&
  (finding.status === 'open' || finding.status === 'stale') &&
  !finding.resolution;

export const failingVerdict = (review: Pick<Review, 'verdicts'>) =>
  review.verdicts?.find((given) => given.verdict === 'fail');

export type ReviewResult = Pick<
  Review,
  'state' | 'incomplete' | 'findings' | 'verdicts' | 'runtimes' | 'replacements'
>;

export function passingReviewers(review: ReviewResult): string[] {
  if (
    review.state !== 'completed' ||
    review.incomplete ||
    failingVerdict(review) ||
    review.findings.some(blockingUnresolved)
  )
    return [];
  const active = review.runtimes.filter(
    (runtime) => !review.replacements?.some((replacement) => replacement.runtime === runtime),
  );
  return active.every((runtime) =>
    review.verdicts?.some((given) => given.runtime === runtime && given.verdict === 'pass'),
  )
    ? active
    : [];
}
