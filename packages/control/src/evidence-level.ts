import type { Review } from '@pantheon/domain';
import { runtimeIndependence } from './runtime-vendor.js';
import { passingReviewers, type ReviewResult } from './review-verdict.js';

export function planItemEvidence(facts: {
  landed: boolean;
  accepted: boolean;
  gate?: 'passed' | 'failed' | 'skipped';
  review?: ReviewResult & Pick<Review, 'range'>;
  landed_head?: string;
  writer?: string;
}):
  | {
      level: 'report' | 'gate' | 'reviewed' | 'accepted';
      reviewer?: 'other_vendor' | 'other_runtime';
    }
  | undefined {
  if (facts.accepted) return { level: 'accepted' };
  if (!facts.landed) return undefined;
  const writer = facts.writer;
  const independent =
    facts.review?.range && facts.review.range.to_sha === facts.landed_head && writer
      ? passingReviewers(facts.review)
          .map((runtime) => runtimeIndependence([writer], runtime))
          .filter((independence) => independence !== 'same_runtime')
      : [];
  if (independent.length)
    return {
      level: 'reviewed',
      reviewer: independent.includes('other_vendor') ? 'other_vendor' : 'other_runtime',
    };
  return facts.gate === 'passed' ? { level: 'gate' } : { level: 'report' };
}
