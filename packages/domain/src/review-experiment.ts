import type { Entity } from './index.js';

export interface ReviewExperiment extends Entity {
  project_id: string;
  label: string;
  policy: 'prior_findings_v1';
  started_at: number;
  started_by: string;
  stopped_at?: number;
}

export interface ReviewExperimentExposure {
  experiment_id: string;
  arm: 'control' | 'prior_findings';
  previous_review_id: string;
  bytes_added: number;
  implementation_hash?: string;
  evidence_hash?: string;
  prepared_prompt_hash?: string;
}

export interface ReviewExperimentResult {
  review_id: string;
  delivery_id: string;
  contract_version: number;
  head_sha: string;
  exposure: ReviewExperimentExposure;
  state: 'running' | 'passed' | 'changes_requested' | 'incomplete';
  gate_failed: boolean;
  landed_sha: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
}

export interface ReviewExperimentReport {
  experiment: ReviewExperiment;
  arms: Record<
    ReviewExperimentExposure['arm'],
    {
      enrolled: number;
      settled: number;
      passed: number;
      gate_failed: number;
      landed: number;
      measured_tokens: number;
      input_tokens: number;
      output_tokens: number;
    }
  >;
  recent: ReviewExperimentResult[];
}
