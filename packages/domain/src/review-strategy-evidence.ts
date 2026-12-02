import type { Entity, ReviewStrategyAdoption } from './index.js';

export interface ReviewStrategyMapping extends Entity {
  project_id: string;
  root: string;
  external_project: string;
  domain: 'coding';
  family: 'delivery_review_followup';
  required_checks: string[];
  checks_hash: string;
  root_identity: string;
  mapped_at: number;
}

export interface ReviewStrategySource {
  project_id: string;
  root: string;
  family: 'delivery_review_followup';
  strategy: 'prior_findings_v1';
  experiment_id: string;
  review_id: string;
  previous_review_id: string;
  delivery_id: string;
  contract_version: number;
  contract_hash: string;
  range: { base: string; head: string };
  input_hash: string;
  implementation_hash: string;
  evidence_hash: string;
  prepared_prompt_hash: string;
  dispatched_prompt_hash: string;
  runtime: string;
  adapter_version: string;
  model: string;
  effort: string;
  source_hash: string;
}

interface ReviewStrategyCheck {
  id: string;
  scope: string;
  outcome: 'pass' | 'fail' | 'unknown';
}
interface ReviewStrategyPair {
  split: 'dev';
  case_id: string;
  input_hash: string;
  baseline_run_id: string;
  treatment_run_id: string;
  baseline_receipt_id: string;
  treatment_receipt_id: string;
  baseline_prompt_hash: string;
  treatment_prompt_hash: string;
  baseline: 'pass' | 'fail' | 'unknown';
  treatment: 'pass' | 'fail' | 'unknown';
  cost_within_limit: boolean | null;
  new_misses: number | null;
  new_false_blocks: number | null;
}

export interface ReviewStrategyAttestation {
  schema_version: 1;
  state: 'active' | 'suspended';
  project_id: string;
  external_project: string;
  root: string;
  family: ReviewStrategySource['family'];
  strategy: ReviewStrategySource['strategy'];
  runtime: string;
  adapter_version: string;
  model: string;
  effort: string;
  implementation_hash: string;
  source_hash: string;
  review_id: string;
  source_case_id: string;
  source_run_id: string;
  source_receipt_id: string;
  candidate_id: string;
  candidate_hash: string;
  release_id: string;
  checks_hash: string;
  issued_at: number;
  expires_at: number;
  checks: ReviewStrategyCheck[];
  pairs: ReviewStrategyPair[];
}
export interface ReviewStrategyEvidence extends ReviewStrategyAttestation, Entity {
  mapping_revision: number;
  verified_at: number;
  signer_hash: string;
  signer_spki_der_base64: string;
  signature_base64: string;
  attestation_hash: string;
  eligible: boolean;
  reason?: string;
}
export interface ReviewStrategyEvidenceView {
  mapping: ReviewStrategyMapping | null;
  registrations: {
    external_project: string;
    root: string;
    checks: { id: string; scope: string }[];
  }[];
  sources: ReviewStrategySource[];
  evidence: ReviewStrategyEvidence[];
  adoptions?: ReviewStrategyAdoption[];
  provider_status: 'ready' | 'unavailable';
  reason?: string;
}
