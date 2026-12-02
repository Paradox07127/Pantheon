import type { Entity } from './index.js';

export interface DeliveryCoordinatorBinding extends Entity {
  project_id: string;
  coordinator_id: string;
  session_id: string;
  runtime: string;
  generation: number;
  created_at: number;
}

export interface DeliveryCoordinatorPolicy extends Entity {
  project_id: string;
  binding_generation: number;
  scope_generation: number;
  expires_at: number;
  max_turns_per_day: number;
  min_interval_seconds: number;
  quiet_start_utc?: number;
  quiet_end_utc?: number;
  enabled: boolean;
}

type CoordinatorBatchState =
  'queued' | 'sending' | 'delivered' | 'acknowledged' | 'unknown' | 'failed' | 'cancelled';

export interface DeliveryCoordinatorBatch extends Entity {
  project_id: string;
  coordinator_id: string;
  binding_generation: number;
  scope_generation: number;
  policy_revision: number;
  session_id: string;
  runtime: string;
  turn_id: string;
  decision_ids: string[];
  batch_hash: string;
  state: CoordinatorBatchState;
  created_at: number;
  sent_at?: number;
  delivered_at?: number;
  acknowledged_at?: number;
  finished_at?: number;
  reason?: string;
}

export interface DeliveryCoordinatorRuntimeView {
  binding: DeliveryCoordinatorBinding | null;
  policy: DeliveryCoordinatorPolicy | null;
  batches: DeliveryCoordinatorBatch[];
  wait_reason?: string;
  runtimes: string[];
}
