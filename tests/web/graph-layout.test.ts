import { describe, expect, it } from 'vitest';
import {
  layoutGraph,
  type Box,
  type GraphLayout,
  type GraphSpec,
} from '@/components/visual/graph-layout';

const room = { x: 1200, y: 800 };
const EDGE = 0.5;

const node = (id: string, label: string, group?: string): GraphSpec['nodes'][number] => ({
  id,
  label,
  detail: ['未开始 0/5'],
  ...(group && { group }),
});

const retiredAndCleanup: GraphSpec = {
  direction: 'LR',
  groups: [
    { id: 'retire', label: '旧接口退役与启动验证' },
    { id: 'cleanup', label: '落地后的分支清理' },
    { id: 'dogfood', label: '自用一周验收' },
  ],
  nodes: [
    node('a1', '清理会话默认设置里的 lead 角色', 'retire'),
    node('a2', '验证普通 Codex 会话启动时的技能加载', 'retire'),
    node('a3', '运行图改从会话列表读用量和回合数', 'retire'),
    node('a4', '退役 /v1/board 与 pnpm cli board', 'retire'),
    node('b1', '让 cleanup.sh 识别 Pantheon 的压缩合并', 'cleanup'),
    node('c1', '核对并结项 11 月 21 日开始的自用周', 'dogfood'),
  ],
  edges: [{ from: 'a3', to: 'a4', style: 'async' }],
};

const threeLevels: GraphSpec = {
  direction: 'TB',
  groups: [
    { id: 'outer', label: '平台' },
    { id: 'middle', label: '服务层', parent: 'outer' },
    { id: 'inner', label: '存储', parent: 'middle' },
    { id: 'side', label: '外部依赖' },
  ],
  nodes: [
    node('gate', '网关', 'outer'),
    node('api', '接口服务', 'middle'),
    node('worker', '后台任务', 'middle'),
    node('db', '主数据库', 'inner'),
    node('cache', '缓存', 'inner'),
    node('mail', '邮件服务', 'side'),
    node('user', '用户'),
  ],
  edges: [
    { from: 'user', to: 'gate' },
    { from: 'gate', to: 'api' },
    { from: 'api', to: 'db' },
    { from: 'api', to: 'cache' },
    { from: 'worker', to: 'db' },
    { from: 'worker', to: 'mail' },
  ],
};

const ungrouped: GraphSpec = {
  direction: 'LR',
  nodes: [
    node('read', '读取配置'),
    node('check', '校验参数'),
    node('plan', '生成计划'),
    node('run', '执行步骤'),
    node('report', '汇总结果'),
    node('retry', '重试失败项'),
  ],
  edges: [
    { from: 'read', to: 'check' },
    { from: 'check', to: 'plan' },
    { from: 'plan', to: 'run' },
    { from: 'run', to: 'report' },
    { from: 'run', to: 'retry' },
    { from: 'retry', to: 'run', style: 'return' },
  ],
};

const ungroupedBefore: [string, number, number][] = [
  ['read', 0, 8],
  ['check', 136, 8],
  ['plan', 272, 8],
  ['run', 408, 8],
  ['report', 544, 0],
  ['retry', 544, 64],
];

const inside = (inner: Box, outer: Box) =>
  inner.x >= outer.x - EDGE &&
  inner.y >= outer.y - EDGE &&
  inner.x + inner.width <= outer.x + outer.width + EDGE &&
  inner.y + inner.height <= outer.y + outer.height + EDGE;

const intersects = (a: Box, b: Box) =>
  a.x + EDGE < b.x + b.width &&
  b.x + EDGE < a.x + a.width &&
  a.y + EDGE < b.y + b.height &&
  b.y + EDGE < a.y + a.height;

function problems(spec: GraphSpec, layout: GraphLayout): string[] {
  const parent = new Map((spec.groups ?? []).map((g) => [g.id, g.parent]));
  const above = (id: string): string[] => {
    const up = parent.get(id);
    return up ? [up, ...above(up)] : [];
  };
  const box = new Map(layout.groups.map((g) => [g.id, g]));
  const found: string[] = [];
  for (const g of layout.groups) {
    const up = parent.get(g.id);
    if (up && !inside(g, box.get(up)!)) found.push(`group ${g.id} sticks out of ${up}`);
  }
  for (const [i, a] of layout.groups.entries())
    for (const b of layout.groups.slice(i + 1)) {
      if (above(a.id).includes(b.id) || above(b.id).includes(a.id)) continue;
      if (intersects(a, b)) found.push(`groups ${a.id} and ${b.id} intersect`);
    }
  for (const n of layout.nodes)
    if (n.group && !inside(n, box.get(n.group)!))
      found.push(`node ${n.id} sticks out of ${n.group}`);
  return found;
}

describe('graph layout geometry', () => {
  it.each([
    { name: 'flat groups side by side', spec: retiredAndCleanup, before: undefined },
    { name: 'three levels of nested groups', spec: threeLevels, before: undefined },
    { name: 'a graph without groups', spec: ungrouped, before: ungroupedBefore },
  ])('$name keeps group boxes apart and nested', async ({ spec, before }) => {
    const layout = await layoutGraph(spec, room);
    expect(layout.groups).toHaveLength(spec.groups?.length ?? 0);
    expect(problems(spec, layout)).toEqual([]);
    if (before)
      expect(layout.nodes.map((n): [string, number, number] => [n.id, n.x, n.y])).toEqual(before);
  });
});
