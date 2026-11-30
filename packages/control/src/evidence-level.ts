import { runtimeIndependence } from './runtime-vendor.js';

export function planItemEvidence(facts: {
  landed: boolean;
  accepted: boolean;
  gate?: 'passed' | 'failed' | 'skipped';
  review?: {
    failed: boolean;
    to_sha?: string;
    verdicts: { runtime: string; verdict: 'pass' | 'fail' }[];
  };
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
    facts.review &&
    !facts.review.failed &&
    facts.review.to_sha !== undefined &&
    facts.review.to_sha === facts.landed_head &&
    writer
      ? facts.review.verdicts
          .filter((given) => given.verdict === 'pass')
          .map((given) => runtimeIndependence([writer], given.runtime))
          .filter((independence) => independence !== 'same_runtime')
      : [];
  if (independent.length)
    return {
      level: 'reviewed',
      reviewer: independent.includes('other_vendor') ? 'other_vendor' : 'other_runtime',
    };
  return facts.gate === 'passed' ? { level: 'gate' } : { level: 'report' };
}
