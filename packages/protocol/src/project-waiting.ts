import type { NeedsYouItem } from '@pantheon/domain';

export interface ProjectWaiting {
  by_decision: Partial<Record<NeedsYouItem['decision'], number>>;
  longest_wait_ms: number;
}
