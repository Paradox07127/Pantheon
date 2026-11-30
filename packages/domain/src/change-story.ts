import type { Entity, LandingItem } from './index.js';

export type StoryKind = 'added' | 'behavior' | 'fix' | 'refactor' | 'style' | 'test' | 'config';
export type StorySurface = 'ui' | 'api' | 'cli' | 'data' | 'internal';
export type StorySide = 'before' | 'after' | 'both';
export interface StoryAnchor {
  file: string;
  quote: string;
}
export interface FlowDiagram {
  type: 'flow';
  title: string;
  lanes: string[];
  nodes: { id: string; label: string; lane: string; side: StorySide; anchor?: StoryAnchor }[];
  edges: { from: string; to: string; label?: string; side: StorySide }[];
}
export interface DecisionDiagram {
  type: 'decision';
  title: string;
  rows: {
    case: string;
    before: string;
    after: string;
    before_anchor?: StoryAnchor;
    after_anchor?: StoryAnchor;
  }[];
}
export interface TypeDiagram {
  type: 'type';
  name: string;
  file: string;
  fields: { name: string; type: string; side: StorySide; quote: string }[];
}
export interface UiSketch {
  type: 'ui';
  title: string;
  regions: { id: string; label: string; parent?: string; side: StorySide; anchor?: StoryAnchor }[];
}
export type StoryDiagram = FlowDiagram | DecisionDiagram | TypeDiagram | UiSketch;
export interface StoryCardInput {
  title: string;
  kind: StoryKind;
  surface: StorySurface;
  acceptance: number[];
  before: string;
  after: string;
  how: { text: string; hunks: string[] }[];
  hunks: string[];
  tests: string[];
  diagram?: StoryDiagram;
}
export interface StorySubmission {
  overall: { before: string[]; after: string[] };
  cards: StoryCardInput[];
  noise: string[];
}
export interface StoryEvidence {
  source: 'check' | 'gate';
  id: string;
  label: string;
  status: 'passed' | 'failed';
}
export interface StoryCard extends Omit<StoryCardInput, 'diagram'> {
  out_of_scope: boolean;
  evidence: StoryEvidence[];
  diagram?: { spec: StoryDiagram; inferred: string[]; hunks: Record<string, string> };
  shared_with: number[];
}
export interface StoryResult {
  overall: StorySubmission['overall'];
  cards: StoryCard[];
  noise: string[];
  uninterpreted: string[];
  hunk_total: number;
  unmatched_acceptance: number[];
}
export interface StoryTag {
  story_id: string;
}
export interface StoryContext {
  goal: string;
  acceptance: string[];
  task?: import('./memory.js').MemoryTaskScope;
  contract_available: boolean;
  checks: {
    state: 'none' | 'stale' | 'recorded';
    spec_hash: string;
    commands: { name: string; argv: string[]; timeout_ms?: number }[];
    run_id?: string;
    commit?: string;
    recorded_spec_hash?: string;
    checked_at?: number;
    results: NonNullable<LandingItem['gate_results']>;
  };
}
export interface ChangeStory extends Entity {
  project_id: string;
  workbench_session_id?: string;
  source: string;
  from_sha: string;
  to_sha: string;
  state: 'running' | 'ready' | 'failed';
  reason?: string;
  session_id?: string;
  runtime?: string;
  deadline?: number;
  created_at: number;
  context?: StoryContext;
  outdated?: boolean;
  result?: StoryResult;
}
