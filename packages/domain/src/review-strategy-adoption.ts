import type { Entity } from './index.js';

export interface ReviewStrategyUse {
  adoption_id: string;
  evidence_id: string;
  candidate_id: string;
  release_id: string;
  previous_review_id: string;
  implementation_hash: string;
  evidence_hash: string;
  prepared_prompt_hash: string;
  base_prompt_hash: string;
  bytes_added: number;
  state: 'reserved' | 'applied' | 'skipped';
  reason?: string;
  dispatched_prompt_hash?: string;
}

export interface ReviewStrategyAdoption extends Entity {
  project_id: string;
  root: string;
  evidence_id: string;
  evidence_revision: number;
  candidate_id: string;
  release_id: string;
  runtime: string;
  adapter_version: string;
  model: string;
  effort: string;
  implementation_hash: string;
  adopted_at: number;
  adopted_by: string;
  expires_at: number;
  max_uses: number;
  used_count: number;
  status: 'active' | 'exhausted' | 'expired' | 'revoked' | 'invalid';
  reason?: string;
  revoked_at?: number;
  revoked_by?: string;
  recent_uses?: {
    review_id: string;
    delivery_id: string;
    head_sha: string;
    at: number;
    state: ReviewStrategyUse['state'];
    reason?: string;
  }[];
}
