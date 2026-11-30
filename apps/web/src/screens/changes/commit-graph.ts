import type { RepoCommit } from '@pantheon/protocol';

const MAX_COLUMNS = 8;

export interface GraphEdge {
  child: number;
  parent: number | null;
  from: number;
  lane: number;
  to: number;
}

export interface CommitGraphLayout {
  columns: number[];
  edges: GraphEdge[];
  width: number;
}

export function layoutCommitGraph(
  commits: readonly Pick<RepoCommit, 'sha' | 'parents'>[],
): CommitGraphLayout {
  const lanes: Set<string>[] = [];
  const open = (ending: ReadonlySet<number> = new Set()) => {
    const free = lanes.findIndex((lane, i) => lane.size === 0 && !ending.has(i));
    if (free >= 0) return free;
    if (lanes.length < MAX_COLUMNS) return lanes.push(new Set()) - 1;
    return MAX_COLUMNS - 1;
  };
  const waiting = (sha: string) => lanes.findIndex((lane) => lane.has(sha));
  const columns: number[] = [];
  const edges: GraphEdge[] = [];
  const rowOf = new Map(commits.map((c, i) => [c.sha, i]));
  commits.forEach((commit, row) => {
    const expected = waiting(commit.sha);
    const column = expected >= 0 ? expected : open();
    const ending = new Set<number>();
    lanes.forEach((lane, i) => {
      if (lane.delete(commit.sha) && lane.size === 0 && i !== column) ending.add(i);
    });
    columns.push(column);
    commit.parents.forEach((sha, i) => {
      const already = waiting(sha);
      const lane = i === 0 ? column : already >= 0 ? already : open(ending);
      lanes[lane]!.add(sha);
      const parent = rowOf.get(sha);
      edges.push({
        child: row,
        parent: parent !== undefined && parent > row ? parent : null,
        from: column,
        lane,
        to: lane,
      });
    });
  });
  for (const edge of edges) if (edge.parent !== null) edge.to = columns[edge.parent]!;
  return { columns, edges, width: lanes.length };
}
