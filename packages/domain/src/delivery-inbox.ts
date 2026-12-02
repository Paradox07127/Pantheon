import type { Entity } from './index.js';

export interface DeliveryCoordinator extends Entity {
  project_id: string;
  owner_principal_id: string;
  name: string;
  delivery_ids: string[] | null;
  scope_generation: number;
  created_at: number;
  updated_at: number;
}
export type DeliveryInboxKind =
  | 'choose_writer'
  | 'authorize_watch'
  | 'watch_blocked'
  | 'delivery_unknown'
  | 'writer_declined'
  | 'writer_unconfirmed'
  | 'review_failed'
  | 'gate_failed'
  | 'landing_blocked'
  | 'ready_to_land';
type DeliveryInboxAction = 'offer_handoff' | 'arm_watch';
export interface DeliveryInboxDecision extends Entity {
  seq: number;
  project_id: string;
  delivery_id: string;
  title: string;
  root: string;
  branch: string;
  target_branch: string;
  writer: string;
  reviewer: string;
  contract_version: number;
  contract_accepted_at: number | null;
  kind: DeliveryInboxKind;
  status: 'open' | 'done' | 'superseded';
  source_table:
    | 'deliveries'
    | 'reviews'
    | 'landings'
    | 'delivery_handoffs'
    | 'delivery_watches'
    | 'delivery_dispatches';
  source_id: string;
  source_revision: number;
  created_at: number;
  head_sha: string | null;
  target_sha: string | null;
  base_sha: string | null;
  session_id: string | null;
  review_id: string | null;
  handoff_id: string | null;
  watch_id: string | null;
  dispatch_id: string | null;
  landing_id: string | null;
  adoption_id: string | null;
  evidence_id: string | null;
  next_actor: string | null;
  reason: string | null;
  actions: DeliveryInboxAction[];
  read_at?: number;
  resolved_by?: { kind: 'user' | 'handoff' | 'watch'; id: string; command_id: string; at: number };
  superseded_at?: number;
  superseded_by?: string;
}
export interface DeliveryInboxView {
  coordinator: DeliveryCoordinator | null;
  items: DeliveryInboxDecision[];
  next_cursor: number | null;
  has_more: boolean;
}
