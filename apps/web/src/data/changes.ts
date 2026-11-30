import type { Review, ReviewFinding } from '@pantheon/domain';
import type { ChangeRow, ProjectChanges } from '@pantheon/protocol';
import { useProjectQuery } from './project-read';
import { STREAM_KINDS } from './sync';
import { useNewestEvent, useQuery, useRefetchTick } from './workbench-sessions';

export type { ChangeRow };

export type ChangeFilter = 'all' | 'ready' | 'needs_you' | 'merged';

export const CHANGE_FILTERS: readonly ChangeFilter[] = ['all', 'ready', 'needs_you', 'merged'];

const isChanges = (value: unknown): boolean =>
  Array.isArray((value as Partial<ProjectChanges> | null)?.changes);

export function useProjectChanges(projectId: string | null) {
  return useProjectQuery<ProjectChanges>('project.changes', projectId, isChanges);
}

export const sortChanges = (rows: readonly ChangeRow[]): ChangeRow[] =>
  [...rows].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));

export const inFilter = (row: ChangeRow, filter: ChangeFilter): boolean =>
  filter === 'all' || row.status === filter;

export const changeSessionId = (row: ChangeRow): string | null =>
  row.id.startsWith('session:') ? row.id.slice('session:'.length) : null;

export const changeLandingId = (row: ChangeRow): string | null =>
  row.id.startsWith('landing:') ? row.id.slice('landing:'.length) : null;

const reviewParams = (review_id: string) => ({ review_id });
const acceptReview = (value: unknown): Review | null =>
  Array.isArray((value as Partial<Review> | null)?.findings) ? (value as Review) : null;

export function useReview(reviewId: string | null) {
  const last = useNewestEvent(reviewId, (e) => reviewId !== null && e.aggregate_id === reviewId);
  const tick = useRefetchTick(last?.sequence ?? 0, STREAM_KINDS.has(last?.kind ?? ''));
  return useQuery('review.read', reviewId, reviewParams, acceptReview, tick);
}

const GUIDE_FILES = 8;

interface FileRisk {
  path: string;
  blocking: number;
  reports: number;
}

interface ReviewGuideModel {
  blocking: ReviewFinding[];
  reports: number;
  files: FileRisk[];
  more: number;
}

const isOpen = (finding: ReviewFinding): boolean =>
  (finding.status === 'open' || finding.status === 'stale') && !finding.resolution;

const locationPath = (location: string): string => location.replace(/:\d+(?::\d+|-\d+)?$/, '');

export function reviewGuide(review: Pick<Review, 'findings'>): ReviewGuideModel {
  const open = review.findings.filter(isOpen);
  const byPath = new Map<string, FileRisk>();
  for (const finding of open) {
    const path = locationPath(finding.location);
    const risk = byPath.get(path) ?? { path, blocking: 0, reports: 0 };
    if (finding.blocking) risk.blocking++;
    else risk.reports++;
    byPath.set(path, risk);
  }
  const files = [...byPath.values()].sort(
    (a, b) => b.blocking - a.blocking || b.reports - a.reports,
  );
  const blocking = open.filter((finding) => finding.blocking);
  return {
    blocking,
    reports: open.length - blocking.length,
    files: files.slice(0, GUIDE_FILES),
    more: Math.max(0, files.length - GUIDE_FILES),
  };
}
