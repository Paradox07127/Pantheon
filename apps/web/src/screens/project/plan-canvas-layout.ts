import { Graph, layout, type EdgeLabel, type GraphLabel, type NodeLabel } from '@dagrejs/dagre';
import type { ProjectPlanView } from '@pantheon/protocol';
import { t } from '../../i18n';
import type { ShownPlanItem } from './project-model';

type Plan = NonNullable<ProjectPlanView['plan']>;

export const NODE_WIDTH = 232;
export const NODE_HEIGHT = 108;
export const LANE_LABEL_WIDTH = 92;
const LANE_GAP = 16;
const MIN_GAP = 48;
const MAX_GAP = 160;
const ROW_GAP = 16;
const LANE_PADDING = 16;
const MIN_ZOOM = 0.5;
export const MIN_USER_ZOOM = 0.05;
export const MAX_USER_ZOOM = 1.5;
export const COMPACT_ZOOM = 0.6;
export const DOT_ZOOM = 0.15;

export type EdgeState = 'met' | 'active' | 'blocked' | 'pending';

interface CanvasEdge {
  from: string;
  to: string;
  state: EdgeState;
}

export interface CanvasLayout {
  nodes: {
    id: string;
    x: number;
    y: number;
    lane: string | null;
    item?: string;
    milestone?: string;
  }[];
  lanes: { id: string | null; title: string; y: number; height: number; items: string[] }[];
  edges: CanvasEdge[];
  gap: number;
  width: number;
  height: number;
}

const ITEM = 'item:';
const MILESTONE = 'milestone:';
const itemNode = (id: string) => ITEM + id;
const milestoneNode = (id: string) => MILESTONE + id;
export const nodeItem = (nodeId: string) =>
  nodeId.startsWith(ITEM) ? nodeId.slice(ITEM.length) : null;

const abandoned = (item: ShownPlanItem) =>
  item.stage === 'abandoned' || item.status === 'abandoned';

function edgeState(from: ShownPlanItem): EdgeState {
  if (from.stage === 'landed') return 'met';
  if (from.status === 'running' || from.status === 'ready') return 'active';
  if (from.status === 'failed') return 'blocked';
  return 'pending';
}

interface Size {
  width: number;
  height: number;
}

export function fitViewport(graph: Size, box: Size, pad: number) {
  const zoom =
    graph.width && graph.height
      ? Math.max(
          MIN_ZOOM,
          Math.min((box.width - 2 * pad) / graph.width, (box.height - 2 * pad) / graph.height, 1),
        )
      : 1;
  const height = Math.min(box.height, Math.ceil(graph.height * zoom + 2 * pad));
  return {
    zoom,
    x: Math.max(pad, (box.width - graph.width * zoom) / 2),
    y: Math.max(pad, (height - graph.height * zoom) / 2),
    height,
  };
}

export function canvasLayout(
  plan: Plan,
  width: number,
  heights: ReadonlyMap<string, number> = new Map(),
): CanvasLayout {
  const shown = plan.items.filter((item): item is ShownPlanItem => !item.dropped);
  const byId = new Map(shown.map((item) => [item.id, item]));
  const known = new Set(plan.milestones.map((m) => m.id));
  const laneOf = (item: ShownPlanItem) =>
    item.milestone && known.has(item.milestone) ? item.milestone : null;
  const heightOf = (id: string) => heights.get(id) ?? NODE_HEIGHT;

  const itemEdges: CanvasEdge[] = shown.flatMap((item) =>
    [...new Set(item.depends_on ?? [])].flatMap((id) => {
      const upstream = byId.get(id);
      if (!upstream || upstream === item || abandoned(upstream)) return [];
      return [{ from: itemNode(upstream.id), to: itemNode(item.id), state: edgeState(upstream) }];
    }),
  );

  const g: Graph<GraphLabel, NodeLabel, EdgeLabel> = new Graph();
  g.setGraph({ rankdir: 'LR', ranksep: MIN_GAP, nodesep: ROW_GAP, marginx: 0, marginy: 0 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const item of shown)
    g.setNode(itemNode(item.id), { width: NODE_WIDTH, height: heightOf(itemNode(item.id)) });
  for (const e of itemEdges) g.setEdge(e.from, e.to);
  layout(g);
  const xs = [...new Set(shown.map((item) => Math.round(g.node(itemNode(item.id)).x!)))].sort(
    (a, b) => a - b,
  );
  const column = new Map(
    shown.map((item) => [itemNode(item.id), xs.indexOf(Math.round(g.node(itemNode(item.id)).x!))]),
  );
  const rowHint = (id: string) => (column.has(id) ? g.node(id).y! : 0);

  const groups = [
    ...plan.milestones.map((m) => ({ id: m.id as string | null, title: m.title })),
    { id: null, title: t({ id: 'project.plan.other', defaultMessage: 'Other' }) },
  ]
    .map((lane) => ({ ...lane, items: shown.filter((item) => laneOf(item) === lane.id) }))
    .filter((lane) => lane.items.length > 0);

  const edges = [...itemEdges];
  for (const lane of groups) {
    if (lane.id === null) continue;
    const id = milestoneNode(lane.id);
    const members = new Set(lane.items.map((item) => itemNode(item.id)));
    column.set(id, Math.max(...lane.items.map((item) => column.get(itemNode(item.id))!)) + 1);
    for (const item of lane.items) {
      const from = itemNode(item.id);
      if (abandoned(item) || itemEdges.some((e) => e.from === from && members.has(e.to))) continue;
      edges.push({ from, to: id, state: edgeState(item) });
    }
  }

  const columns = Math.max(0, ...column.values()) + 1;
  const gap =
    columns > 1
      ? Math.min(
          MAX_GAP,
          Math.max(
            MIN_GAP,
            (width - LANE_LABEL_WIDTH - LANE_PADDING - columns * NODE_WIDTH) / (columns - 1),
          ),
        )
      : MIN_GAP;
  const laneWidth =
    LANE_LABEL_WIDTH + columns * NODE_WIDTH + Math.max(0, columns - 1) * gap + LANE_PADDING;

  const nodes: CanvasLayout['nodes'] = [];
  const lanes: CanvasLayout['lanes'] = [];
  let y = 0;
  for (const lane of groups) {
    const ids = [
      ...lane.items
        .map((item) => itemNode(item.id))
        .sort((a, b) => column.get(a)! - column.get(b)! || rowHint(a) - rowHint(b)),
      ...(lane.id === null ? [] : [milestoneNode(lane.id)]),
    ];
    const rows: Set<number>[] = [];
    const rowOf = new Map<string, number>();
    for (const id of ids) {
      const parents = edges.filter((e) => e.to === id && rowOf.has(e.from));
      const col = column.get(id)!;
      const skipped = edges
        .filter((e) => e.to === id && column.has(e.from))
        .flatMap((e) =>
          Array.from({ length: Math.max(0, col - column.get(e.from)! - 1) }, (_, i) => col - 1 - i),
        );
      let row = parents.length
        ? Math.round(parents.reduce((sum, e) => sum + rowOf.get(e.from)!, 0) / parents.length)
        : 0;
      while (rows[row]?.has(col) || skipped.some((c) => rows[row]?.has(c))) row++;
      (rows[row] ??= new Set()).add(col);
      rowOf.set(id, row);
    }
    const rowHeight = rows.map(() => 0);
    for (const id of ids)
      rowHeight[rowOf.get(id)!] = Math.max(rowHeight[rowOf.get(id)!]!, heightOf(id));
    const rowTop = rowHeight.map((_, i) =>
      rowHeight.slice(0, i).reduce((sum, h) => sum + h + ROW_GAP, y + LANE_PADDING),
    );
    for (const id of ids)
      nodes.push({
        id,
        x: LANE_LABEL_WIDTH + column.get(id)! * (NODE_WIDTH + gap),
        y: rowTop[rowOf.get(id)!]!,
        lane: lane.id,
        ...(id.startsWith(ITEM) ? { item: id.slice(ITEM.length) } : { milestone: lane.id! }),
      });
    const height =
      2 * LANE_PADDING + rowHeight.reduce((sum, h) => sum + h, 0) + (rows.length - 1) * ROW_GAP;
    lanes.push({
      id: lane.id,
      title: lane.title,
      y,
      height,
      items: lane.items.map((item) => item.id),
    });
    y += height + LANE_GAP;
  }
  return {
    nodes,
    lanes,
    edges,
    gap,
    width: laneWidth,
    height: Math.max(0, y - LANE_GAP),
  };
}
