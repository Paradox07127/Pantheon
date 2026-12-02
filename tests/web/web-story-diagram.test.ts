import { describe, expect, it } from 'vitest';
import type { FlowDiagram, TypeDiagram } from '@pantheon/domain';
import { layoutFlow, typeRows } from '@/screens/sessions/story/story-diagram';

const dispatchFlow: FlowDiagram = {
  type: 'flow',
  title: 'who picks the next writer',
  lanes: ['planner', 'controller', 'lead', 'writer'],
  nodes: [
    { id: 'plan', label: 'split backlog', lane: 'planner', side: 'both' },
    { id: 'signal', label: 'progress signal', lane: 'controller', side: 'both' },
    { id: 'rule', label: 'dispatch by rule', lane: 'controller', side: 'after' },
    { id: 'session', label: 'start lead session', lane: 'lead', side: 'before' },
    { id: 'pick', label: 'lead picks writer', lane: 'lead', side: 'before' },
    { id: 'write', label: 'writer starts', lane: 'writer', side: 'both' },
  ],
  edges: [
    { from: 'plan', to: 'signal', side: 'both' },
    { from: 'signal', to: 'session', side: 'before' },
    { from: 'session', to: 'pick', side: 'before' },
    { from: 'pick', to: 'write', side: 'before' },
    { from: 'signal', to: 'rule', side: 'after' },
    { from: 'rule', to: 'write', side: 'after' },
  ],
};

const overlaps = (
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

describe('layoutFlow', () => {
  it('keeps before-only and after-only nodes apart', () => {
    const layout = layoutFlow(dispatchFlow);
    const side = new Map(dispatchFlow.nodes.map((n) => [n.id, n.side]));
    const before = layout.nodes.filter((n) => side.get(n.id) === 'before');
    const after = layout.nodes.filter((n) => side.get(n.id) === 'after');
    expect(before.length).toBeGreaterThan(0);
    expect(after.length).toBeGreaterThan(0);
    for (const a of before) for (const b of after) expect(overlaps(a, b)).toBe(false);
    for (const a of layout.nodes)
      for (const b of layout.nodes) if (a !== b) expect(overlaps(a, b)).toBe(false);
  });
});

describe('typeRows', () => {
  it('marks added, removed, changed and unchanged fields in first-seen order', () => {
    const spec: TypeDiagram = {
      type: 'type',
      name: 'BacklogEntry',
      file: 'packages/domain/src/planning.ts',
      fields: [
        { name: 'key', type: 'string', side: 'both', quote: 'key: string' },
        { name: 'owner', type: 'string', side: 'before', quote: 'owner: string' },
        { name: 'depends_on', type: 'string[]', side: 'before', quote: 'depends_on' },
        { name: 'writer', type: 'ModelProfile', side: 'after', quote: 'writer?' },
        { name: 'depends_on', type: 'TaskReference[]', side: 'after', quote: 'depends_on' },
        { name: 'lane', type: 'string', side: 'before', quote: 'lane: string' },
        { name: 'lane', type: 'string', side: 'after', quote: 'lane: string' },
      ],
    };
    expect(typeRows(spec)).toEqual([
      { name: 'key', before: 'string', after: 'string', status: 'same' },
      { name: 'owner', before: 'string', status: 'removed' },
      { name: 'depends_on', before: 'string[]', after: 'TaskReference[]', status: 'changed' },
      { name: 'writer', after: 'ModelProfile', status: 'added' },
      { name: 'lane', before: 'string', after: 'string', status: 'same' },
    ]);
  });
});
