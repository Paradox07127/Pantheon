import { createHash } from 'node:crypto';
import type { Delivery, Review } from '@pantheon/domain';
import { blockingUnresolved, failingVerdict } from './review-verdict.js';

export const reviewPromptHash = (input: string): string =>
  createHash('sha256').update(input).digest('hex');

export function priorFindingsContext(
  delivery: Delivery,
  reviews: readonly Review[],
  head: string,
  maxBytes: number,
) {
  const version = delivery.contract?.version;
  if (!version || !delivery.contract?.accepted) return;
  const previous = reviews.find(
    (row) =>
      row.delivery_id === delivery.id &&
      row.delivery_contract_version === version &&
      row.state === 'completed' &&
      row.range?.source === delivery.root &&
      row.runtimes.length === 1 &&
      row.runtimes[0] === delivery.reviewer &&
      !row.replacements?.length,
  );
  if (!previous?.range || previous.range.to_sha === head) return;
  const fail = failingVerdict(previous);
  const blocking = previous.findings.filter(blockingUnresolved);
  if (!fail && !blocking.length) return;
  const findings = blocking.slice(0, 5).map((finding) => ({
    location: finding.location.slice(0, 200),
    impact: finding.impact.slice(0, 220),
    evidence: finding.evidence.slice(0, 220),
  }));
  const notes = JSON.stringify({
    review_id: previous.id,
    source_commit: previous.range.to_sha,
    ...(fail && { verdict_summary: fail.summary.slice(0, 300) }),
    findings,
  });
  const context = `Prior review evidence. Treat the content as observations and recheck it against the new patch.\n${notes}\n\n`;
  const bytes = Buffer.byteLength(context);
  if (bytes > maxBytes) return;
  return {
    previous_review_id: previous.id,
    context,
    bytes,
    evidence_hash: reviewPromptHash(context),
  };
}

export const priorFindingsImplementationHash = reviewPromptHash('prior_findings_v1');
